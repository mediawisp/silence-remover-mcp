import { readdir } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { basename, extname, join, parse } from 'node:path';
import {
  applyDetection,
  buildEdl,
  computeStats,
  createEditState,
  edlToCsv,
  edlToJson,
  requestDetection,
  resolveRemoveRanges,
  type EditState,
  LIMITS,
  type EditStats,
  type FrameRange,
} from '../core/audio';
import { loadAudio, type AudioInfo, type LoadedAudio } from './audio-file';
import { resolveContext, type EngineContext, type ProgressEvent, type ResolvedContext } from './context';
import { runDetection, type DetectionRun } from './detect';
import { EngineError, isAbortError, toEngineError } from './errors';
import { resolveDetection, type DetectionOptions, type ResolvedDetection } from './options';
import { assertAbsent, defaultFormatFor, expandPath, resolveOutput, resolveSidecar, statInput, type InputFile, type OutputFormat } from './paths';
import {
  cutsText,
  formatSeconds,
  percent,
  reviewAdvice,
  reviewReasonFor,
  round,
  summarizeCuts,
  summarizeNoiseFloor,
  summarizePlan,
  type CutSummary,
  type NoiseFloorSummary,
  type PlanSummary,
  type ReviewReason,
} from './result';
import { BITRATES, DEFAULT_BITRATE_KBPS, assertCanWrite, writeAudioOutput, writeTextOutput } from './writer';

export type EdlFormat = 'json' | 'csv';
const EDL_FORMATS: readonly EdlFormat[] = ['json', 'csv'];
export const DEFAULT_MAX_CUTS = 20;
export const MAX_CUTS_LIMIT = 500;
/** Largest EDL returned inline in a result; bigger ones have to be written to a file. */
const INLINE_EDL_LIMIT = 200_000;

/* ---------------------------------------------------------------------------------------------- */
/* Shared pieces                                                                                   */
/* ---------------------------------------------------------------------------------------------- */

export interface Settings {
  /** The preset whose timing values (threshold, minimum silence, kept pause, padding, fade) these settings equal, else `custom`. Mode and operation are separate fields. */
  preset: string;
  basePreset: string;
  mode: string;
  operation: string;
  /** Only in mode "threshold"; the other modes decide for themselves (see `thresholdDbUsed`). */
  thresholdDbfs: number | null;
  minSilenceMs: number;
  retainedPauseMs: number;
  /** What a shortened pause really keeps: never less than twice the padding. `null` unless the operation is "shorten". */
  effectiveRetainedPauseMs: number | null;
  paddingMs: number;
  fadeMs: number;
  trimHead: boolean;
  trimTail: boolean;
  /** Only in mode "vad". */
  vadSensitivity: number | null;
}

function settingsOf(resolved: ResolvedDetection): Settings {
  const c = resolved.config;
  return {
    preset: resolved.preset ?? 'custom',
    basePreset: resolved.basePreset,
    mode: c.mode,
    operation: c.operation,
    thresholdDbfs: c.mode === 'threshold' ? c.thresholdDbfs : null,
    minSilenceMs: c.minSilenceMs,
    retainedPauseMs: c.retainedPauseMs,
    effectiveRetainedPauseMs: c.operation === 'shorten' ? resolved.effectiveRetainedPauseMs : null,
    paddingMs: c.paddingMs,
    fadeMs: c.fadeMs,
    trimHead: c.trimHead,
    trimTail: c.trimTail,
    vadSensitivity: c.mode === 'vad' ? c.vadSensitivity : null,
  };
}

interface PlannedJob {
  file: InputFile;
  loaded: LoadedAudio;
  resolved: ResolvedDetection;
  run: DetectionRun;
  removeRanges: FrameRange[];
  stats: EditStats;
  edit: EditState;
  reviewReason: ReviewReason | null;
  warnings: string[];
}

/** Decode, find the silences, and settle the cuts. Nothing is written here. */
async function planJob(file: InputFile, resolved: ResolvedDetection, ctx: ResolvedContext): Promise<PlannedJob> {
  const loaded = await loadAudio(file, ctx);
  ctx.signal?.throwIfAborted();
  const run = await runDetection(loaded.source, resolved.config, ctx);
  const requested = requestDetection(createEditState({ sampleRate: loaded.source.sampleRate, frames: loaded.source.frames, channels: loaded.source.channels.length }));
  const edit = applyDetection(requested.state, requested.token, run.detection.cuts).state;
  const removeRanges = resolveRemoveRanges(edit);
  const stats = computeStats(edit);
  const reviewReason = reviewReasonFor(run.detection.noiseFloor, stats.removedRatio);

  const warnings = [...loaded.warnings, ...resolved.notes];
  if (run.detection.allSilent) {
    warnings.push('The whole recording is below the threshold (or contains no speech), so no cuts were proposed. Check the file, or lower thresholdDbfs.');
  } else if (stats.cutCount === 0) {
    warnings.push(`No pause of at least ${resolved.config.minSilenceMs} ms was found, so nothing would be removed.`);
    const { thresholdDbfs } = resolved.config;
    const floor = run.noiseFloor;
    // Only when the estimate can be trusted and the recording has no stretch of digital silence (the estimator leaves that
    // out of its percentiles): then the quiet parts really are noise, not silence, and that is why nothing was found.
    if (resolved.config.mode === 'threshold' && !floor.lowConfidence && floor.digitalSilenceRatio < 0.01 && floor.p10 > thresholdDbfs) {
      const suggested = Math.min(LIMITS.thresholdDbfs.max, Math.max(LIMITS.thresholdDbfs.min, round(floor.thresholdDb, 1)));
      warnings.push(
        `The quietest 10% of this recording is at about ${round(floor.p10, 1)} dBFS, louder than the ${thresholdDbfs} dBFS threshold, so background noise between words is probably being counted as sound. ` +
          `Try mode "auto-noise-floor" or "vad", or raise thresholdDbfs to about ${suggested}.`,
      );
    }
  }
  return { file, loaded, resolved, run, removeRanges, stats, edit, reviewReason, warnings };
}

export interface InputSummary {
  path: string;
  container: string;
  codec: string;
  decoder: 'native' | 'ffmpeg';
  durationSeconds: number;
  sampleRate: number;
  channels: number;
  /** Channels in the file, when ffmpeg mixed more than two down to stereo. */
  sourceChannels: number;
  fileSizeBytes: number;
}

const inputSummary = (info: AudioInfo): InputSummary => ({
  path: info.path,
  container: info.container,
  codec: info.codec,
  decoder: info.decoder,
  durationSeconds: round(info.durationSeconds),
  sampleRate: info.sampleRate,
  channels: info.channels,
  sourceChannels: info.sourceChannels,
  fileSizeBytes: info.fileSizeBytes,
});

export interface Timings {
  decodeMs: number;
  detectMs: number;
  writeMs: number | null;
  totalMs: number;
  /** Seconds of audio handled per second of work. */
  realtimeFactor: number;
}

/** The part of the answer that analysis and removal share. */
export interface PlanReport {
  input: InputSummary;
  settings: Settings;
  /** The threshold that was applied. `null` in mode "vad", which does not use one. */
  thresholdDbUsed: number | null;
  noiseFloor: NoiseFloorSummary;
  /** Share of the recording that is speech (mode "vad" only). */
  speechPercent: number | null;
  result: PlanSummary;
  cuts: { total: number; shown: number; items: CutSummary[] };
  needsReview: boolean;
  reviewReason: ReviewReason | null;
  reviewAdvice: string | null;
  warnings: string[];
}

function reportOf(job: PlannedJob, maxCuts: number): PlanReport {
  const { loaded, run, resolved, stats } = job;
  const advice = reviewAdvice(job.reviewReason, percent(stats.removedRatio));
  return {
    input: inputSummary(loaded.info),
    settings: settingsOf(resolved),
    thresholdDbUsed: resolved.config.mode === 'vad' ? null : round(run.detection.thresholdDbUsed, 1),
    noiseFloor: summarizeNoiseFloor(run.noiseFloor, resolved.config.mode === 'auto-noise-floor'),
    speechPercent: run.speechShare === null ? null : percent(run.speechShare),
    result: summarizePlan(stats, job.removeRanges, loaded.source.sampleRate),
    cuts: summarizeCuts(job.removeRanges, loaded.source.frames, loaded.source.sampleRate, maxCuts),
    needsReview: job.reviewReason !== null,
    reviewReason: job.reviewReason,
    reviewAdvice: advice,
    warnings: job.warnings,
  };
}

function timingsOf(job: PlannedJob, started: number, writeMs: number | null): Timings {
  const totalMs = performance.now() - started;
  return {
    decodeMs: Math.round(job.loaded.decodeMs),
    detectMs: Math.round(job.run.detectMs),
    writeMs: writeMs === null ? null : Math.round(writeMs),
    totalMs: Math.round(totalMs),
    realtimeFactor: totalMs > 0 ? round(job.loaded.info.durationSeconds / (totalMs / 1000), 1) : 0,
  };
}

function edlText(job: PlannedJob, format: EdlFormat, includeFileName: boolean): string {
  const edl = buildEdl(job.edit, job.resolved.config);
  return format === 'json' ? edlToJson(edl, includeFileName ? { includeFileName: basename(job.file.requested) } : {}) : edlToCsv(edl);
}

function checkMaxCuts(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_CUTS;
  if (!Number.isInteger(value) || value < 0 || value > MAX_CUTS_LIMIT)
    throw new EngineError('invalid-argument', `maxCuts must be a whole number between 0 and ${MAX_CUTS_LIMIT} (got ${value}).`);
  return value;
}

function checkBitrate(value: number | undefined): number {
  if (value === undefined) return DEFAULT_BITRATE_KBPS;
  if (!(BITRATES as readonly number[]).includes(value)) throw new EngineError('invalid-argument', `bitrateKbps must be one of ${BITRATES.join(', ')} (got ${value}).`);
  return value;
}

function checkEdlFormat(value: string | undefined, path: string | undefined): EdlFormat | undefined {
  if (value !== undefined) {
    if (!EDL_FORMATS.includes(value as EdlFormat)) throw new EngineError('invalid-argument', `edlFormat must be "json" or "csv" (got "${value}").`);
    return value as EdlFormat;
  }
  if (path === undefined) return undefined;
  const ext = extname(path).toLowerCase();
  if (ext === '.json') return 'json';
  if (ext === '.csv') return 'csv';
  throw new EngineError('invalid-argument', 'edlPath must end in .json or .csv (or pass edlFormat).');
}

/* ---------------------------------------------------------------------------------------------- */
/* analyze                                                                                         */
/* ---------------------------------------------------------------------------------------------- */

export interface AnalyzeRequest extends DetectionOptions {
  inputPath: string;
  /** Return the edit decision list inline in this format. With `edlPath` it only picks the file's format. */
  edlFormat?: EdlFormat | undefined;
  /** Put the source file name (not its path) into a JSON EDL. Off by default: EDLs are often shared. */
  includeFileName?: boolean | undefined;
  /** How many cuts to list (the first ones in time order). Default 20. */
  maxCuts?: number | undefined;
  /**
   * Write the edit decision list to this file (.json or .csv) instead of returning it, however long it is. The MCP tool does
   * not offer this, because it never writes anything; the command line does.
   */
  edlPath?: string | undefined;
  /** Replace an existing `edlPath`. Only the command line (`--force`) sets this. */
  overwrite?: boolean | undefined;
}

export interface AnalyzeResult extends PlanReport {
  summary: string;
  edl?: { format: EdlFormat; content: string };
  /** The file the edit decision list was written to (only when `edlPath` was given). */
  edlPath: string | null;
  timings: Timings;
}

const modeText = (report: PlanReport): string =>
  report.settings.mode === 'vad'
    ? 'voice detection'
    : report.settings.mode === 'auto-noise-floor'
      ? `auto noise floor, threshold ${report.thresholdDbUsed} dBFS`
      : `volume threshold ${report.thresholdDbUsed} dBFS`;

/** Finds the silences and says what removing them would do. Writes nothing and changes nothing. */
export async function analyzeFile(request: AnalyzeRequest, context: EngineContext = {}): Promise<AnalyzeResult> {
  const ctx = resolveContext(context);
  const started = performance.now();
  const resolved = resolveDetection(request);
  const maxCuts = checkMaxCuts(request.maxCuts);
  const edlFormat = checkEdlFormat(request.edlFormat, request.edlPath);
  const overwrite = request.overwrite === true;
  const file = await statInput(request.inputPath);
  const edlPath = request.edlPath === undefined ? null : await resolveSidecar(request.edlPath, 'edlPath', file, []);
  if (edlPath && !overwrite) await assertAbsent(edlPath);

  try {
    const job = await planJob(file, resolved, ctx);
    const report = reportOf(job, maxCuts);
    const result: AnalyzeResult = {
      summary: `${formatSeconds(report.result.removedSeconds)} of ${formatSeconds(report.result.originalSeconds)} (${report.result.removedPercent}%) would be removed in ${cutsText(report.result.cutCount)} (${modeText(report)}).`,
      ...report,
      edlPath,
      timings: timingsOf(job, started, null),
    };
    if (edlFormat) {
      const content = edlText(job, edlFormat, request.includeFileName === true);
      if (edlPath) {
        await writeTextOutput(edlPath, content, overwrite);
      } else if (content.length > INLINE_EDL_LIMIT) {
        result.warnings.push('The edit decision list is too large to return inline; use remove_silence with dryRun and edlPath (or the CLI) to write it to a file.');
      } else {
        result.edl = { format: edlFormat, content };
      }
    }
    return result;
  } catch (error) {
    throw toEngineError(error, { path: file.requested, access: 'read' });
  }
}

/* ---------------------------------------------------------------------------------------------- */
/* remove                                                                                          */
/* ---------------------------------------------------------------------------------------------- */

export interface RemoveRequest extends DetectionOptions {
  inputPath: string;
  /** Where to write; its extension (.wav, .mp3, .m4a, .flac) picks the format. Default: `<name>.trimmed.<ext>` next to the input. */
  outputPath?: string | undefined;
  /** Folder for the default name (used by batch). */
  outputDir?: string | undefined;
  /** Container for the default name; default: the same as the input when it can be written, else WAV. Ignored when outputPath is given. */
  outputFormat?: OutputFormat | undefined;
  /** Where to write the cut list (.json or .csv). */
  edlPath?: string | undefined;
  edlFormat?: EdlFormat | undefined;
  includeFileName?: boolean | undefined;
  /** Plan only: no audio is written (the EDL still is, when edlPath is given). */
  dryRun?: boolean | undefined;
  /** Replace existing output files. Only the CLI (`--force`) ever sets this; the MCP tools never overwrite. The input is never replaced. */
  overwrite?: boolean | undefined;
  /** Bit rate for .mp3 and .m4a output. Default 192. */
  bitrateKbps?: number | undefined;
  maxCuts?: number | undefined;
}

export interface RemoveResult extends PlanReport {
  summary: string;
  dryRun: boolean;
  /** The audio file that was written; `null` on a dry run. */
  outputPath: string | null;
  /** On a dry run, where the audio would have gone. */
  wouldWritePath: string | null;
  outputFormat: OutputFormat;
  outputBytes: number | null;
  edlPath: string | null;
  /** Samples that had to be hard-limited when converting to 16 bit (normally 0). */
  clippedSamples: number;
  timings: Timings;
}

/**
 * Cuts the silences out and writes a new file. The input is only ever read. The output never replaces an existing file
 * (unless `overwrite` says so), and a failed or cancelled run leaves no partial output.
 */
export async function removeSilenceFile(request: RemoveRequest, context: EngineContext = {}): Promise<RemoveResult> {
  const ctx = resolveContext(context);
  const started = performance.now();
  const resolved = resolveDetection(request);
  const maxCuts = checkMaxCuts(request.maxCuts);
  const bitrateKbps = checkBitrate(request.bitrateKbps);
  const dryRun = request.dryRun === true;
  const overwrite = request.overwrite === true;
  const edlFormat = checkEdlFormat(request.edlFormat, request.edlPath);
  const file = await statInput(request.inputPath);

  // Everything that can be checked without reading the audio is checked first, so a typo costs a second, not a minute.
  const target = await resolveOutput({ input: file, outputPath: request.outputPath, outputDir: request.outputDir, defaultFormat: request.outputFormat ?? defaultFormatFor(file) });
  const edlPath = request.edlPath === undefined ? null : await resolveSidecar(request.edlPath, 'edlPath', file, [target.path]);
  if (!dryRun) {
    if (!overwrite) await assertAbsent(target.path);
    await assertCanWrite(target.format, ctx);
  }
  if (edlPath && !overwrite) await assertAbsent(edlPath);

  try {
    const job = await planJob(file, resolved, ctx);
    if (job.stats.resultFrames === 0)
      throw new EngineError('empty-result', 'Everything would be removed, so there would be nothing left to write.', {
        hint: 'Use a lower thresholdDbfs, a larger minSilenceMs, or the operation "trim-ends".',
      });
    const report = reportOf(job, maxCuts);

    let outputBytes: number | null = null;
    let clippedSamples = 0;
    let writeMs: number | null = null;
    if (!dryRun) {
      const written = await writeAudioOutput(
        job.loaded.source,
        job.removeRanges,
        {
          target,
          overwrite,
          bitrateKbps,
          fadeFrames: Math.round((resolved.config.fadeMs * job.loaded.source.sampleRate) / 1000),
          sourceIs16BitInteger: job.loaded.sourceIs16BitInteger,
        },
        ctx,
      );
      outputBytes = written.bytes;
      clippedSamples = written.clippedSamples;
      writeMs = written.writeMs;
      if (clippedSamples > 0) report.warnings.push(`${clippedSamples} samples had to be limited to the 16-bit range (the source was already at full scale).`);
    }
    if (edlPath && edlFormat) await writeTextOutput(edlPath, edlText(job, edlFormat, request.includeFileName === true), overwrite);

    const verb = dryRun ? 'Dry run' : `Wrote ${target.path}`;
    return {
      summary: `${verb}: ${formatSeconds(report.result.resultSeconds)} from ${formatSeconds(report.result.originalSeconds)} (${report.result.removedPercent}% removed in ${cutsText(report.result.cutCount)}, ${modeText(report)}).`,
      ...report,
      dryRun,
      outputPath: dryRun ? null : target.path,
      wouldWritePath: dryRun ? target.path : null,
      outputFormat: target.format,
      outputBytes,
      edlPath,
      clippedSamples,
      timings: timingsOf(job, started, writeMs),
    };
  } catch (error) {
    throw toEngineError(error, { path: file.requested, access: 'read' });
  }
}

/* ---------------------------------------------------------------------------------------------- */
/* batch                                                                                           */
/* ---------------------------------------------------------------------------------------------- */

export const BATCH_FILE_LIMIT = 1000;
const BATCH_EXTENSIONS = ['.wav', '.mp3', '.m4a', '.flac', '.ogg', '.oga', '.opus', '.aac', '.aiff', '.aif', '.wma', '.mp4', '.mov', '.mkv', '.webm'];

export interface BatchRequest extends DetectionOptions {
  /** Explicit files. */
  inputPaths?: string[] | undefined;
  /** Or every audio/video file directly inside this folder (not its sub-folders). */
  inputDir?: string | undefined;
  /** With `inputDir`: only files with these extensions (with or without the dot). */
  extensions?: string[] | undefined;
  /** Where results go; default: next to each input as `<name>.trimmed.<ext>`. Created when missing. */
  outputDir?: string | undefined;
  /** Container for the results; default: the same as each input when it can be written, else WAV. */
  outputFormat?: OutputFormat | undefined;
  bitrateKbps?: number | undefined;
  /** Keep going after a file fails (default true). */
  continueOnError?: boolean | undefined;
  overwrite?: boolean | undefined;
}

export interface BatchFileResult {
  inputPath: string;
  status: 'done' | 'failed' | 'skipped';
  outputPath?: string;
  originalSeconds?: number;
  resultSeconds?: number;
  removedSeconds?: number;
  removedPercent?: number;
  cuts?: number;
  needsReview?: boolean;
  reviewReason?: ReviewReason | null;
  warnings?: string[];
  error?: { code: string; message: string; hint?: string };
  /** Why a file was left alone (`output-exists`). */
  reason?: string;
}

export interface BatchResult {
  summary: string;
  total: number;
  done: number;
  failed: number;
  skipped: number;
  /** Why the run ended before every file was handled: the caller cancelled it, or a file failed with continueOnError off. */
  stoppedBecause: 'cancelled' | 'error' | null;
  totalOriginalSeconds: number;
  totalSavedSeconds: number;
  needsReview: { inputPath: string; outputPath: string | undefined; reason: ReviewReason; removedPercent: number }[];
  reviewAdvice: string | null;
  files: BatchFileResult[];
  totalMs: number;
}

export async function listBatchInputs(request: Pick<BatchRequest, 'inputPaths' | 'inputDir' | 'extensions'>): Promise<string[]> {
  const hasPaths = request.inputPaths !== undefined && request.inputPaths.length > 0;
  const hasDir = request.inputDir !== undefined;
  if (hasPaths === hasDir) throw new EngineError('invalid-argument', 'Give either inputPaths or inputDir (exactly one).');
  if (hasPaths) {
    if (request.inputPaths!.length > BATCH_FILE_LIMIT) throw new EngineError('invalid-argument', `At most ${BATCH_FILE_LIMIT} files per batch.`);
    return request.inputPaths!.map((path) => expandPath(path, 'inputPaths'));
  }
  const dir = expandPath(request.inputDir, 'inputDir');
  const wanted = (request.extensions ?? BATCH_EXTENSIONS).map((ext) => (ext.startsWith('.') ? ext : `.${ext}`).toLowerCase());
  let names: string[];
  try {
    names = (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isFile() || entry.isSymbolicLink()).map((entry) => entry.name);
  } catch (error) {
    throw toEngineError(error, { path: dir, access: 'read' });
  }
  const files = names
    // Hidden files (.DS_Store, our own .part files) and results of an earlier run are never inputs.
    .filter((name) => !name.startsWith('.') && !parse(name).name.endsWith('.trimmed') && wanted.includes(extname(name).toLowerCase()))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((name) => join(dir, name));
  if (files.length === 0)
    throw new EngineError('input-not-found', `No audio files (${wanted.join(', ')}) found directly in "${dir}".`, {
      hint: 'Check the folder, or pass extensions to widen the filter.',
    });
  if (files.length > BATCH_FILE_LIMIT) throw new EngineError('invalid-argument', `"${dir}" has ${files.length} matching files; at most ${BATCH_FILE_LIMIT} per batch.`);
  return files;
}

/**
 * One file after another (so memory never holds more than one recording). A file that fails does not stop the rest unless
 * `continueOnError` is false; a file whose output already exists is skipped, not replaced.
 */
export async function batchRemoveSilence(request: BatchRequest, context: EngineContext = {}): Promise<BatchResult> {
  const started = performance.now();
  resolveDetection(request);
  checkBitrate(request.bitrateKbps);
  const inputs = await listBatchInputs(request);
  const continueOnError = request.continueOnError !== false;
  const files: BatchFileResult[] = [];
  let stoppedBecause: BatchResult['stoppedBecause'] = null;

  for (const [index, inputPath] of inputs.entries()) {
    if (context.signal?.aborted) {
      stoppedBecause = 'cancelled';
      break;
    }
    const label = `file ${index + 1}/${inputs.length}: ${basename(inputPath)}`;
    const perFile: EngineContext = {
      ...context,
      onProgress: context.onProgress
        ? (event: ProgressEvent) =>
            context.onProgress?.({ ...event, message: event.message ? `${label} - ${event.message}` : label, file: { index, count: inputs.length, name: basename(inputPath) } })
        : undefined,
    };
    try {
      const result = await removeSilenceFile(
        {
          ...request,
          inputPath,
          outputPath: undefined,
          edlPath: undefined,
          dryRun: false,
        },
        perFile,
      );
      files.push({
        inputPath,
        status: 'done',
        ...(result.outputPath ? { outputPath: result.outputPath } : {}),
        originalSeconds: result.result.originalSeconds,
        resultSeconds: result.result.resultSeconds,
        removedSeconds: result.result.removedSeconds,
        removedPercent: result.result.removedPercent,
        cuts: result.result.cutCount,
        needsReview: result.needsReview,
        reviewReason: result.reviewReason,
        ...(result.warnings.length > 0 ? { warnings: result.warnings } : {}),
      });
    } catch (error) {
      if (isAbortError(error) || (error instanceof EngineError && error.code === 'cancelled')) {
        stoppedBecause = 'cancelled';
        break;
      }
      const failure = toEngineError(error, { path: inputPath });
      if (failure.code === 'output-exists') {
        files.push({ inputPath, status: 'skipped', reason: 'output-exists', error: { code: failure.code, message: failure.message } });
        continue;
      }
      files.push({ inputPath, status: 'failed', error: { code: failure.code, message: failure.message, ...(failure.hint ? { hint: failure.hint } : {}) } });
      if (!continueOnError) {
        stoppedBecause = 'error';
        break;
      }
    }
  }

  const done = files.filter((file) => file.status === 'done');
  const totalOriginalSeconds = round(done.reduce((sum, file) => sum + (file.originalSeconds ?? 0), 0));
  const totalSavedSeconds = round(done.reduce((sum, file) => sum + (file.removedSeconds ?? 0), 0));
  const review = done
    .filter((file) => file.needsReview && file.reviewReason)
    .map((file) => ({ inputPath: file.inputPath, outputPath: file.outputPath, reason: file.reviewReason as ReviewReason, removedPercent: file.removedPercent ?? 0 }));
  const failed = files.filter((file) => file.status === 'failed').length;
  const skipped = files.filter((file) => file.status === 'skipped').length;
  const pending = inputs.length - files.length;

  return {
    summary:
      `${done.length} of ${inputs.length} files done, ${formatSeconds(totalSavedSeconds)} removed` +
      `${failed ? `, ${failed} failed` : ''}${skipped ? `, ${skipped} skipped (output exists)` : ''}${pending > 0 ? `, ${pending} not processed` : ''}` +
      `${review.length ? `, ${review.length} worth a review` : ''}.`,
    total: inputs.length,
    done: done.length,
    failed,
    skipped,
    stoppedBecause,
    totalOriginalSeconds,
    totalSavedSeconds,
    needsReview: review,
    reviewAdvice: review.length > 0 ? reviewAdvice(review[0]!.reason, review[0]!.removedPercent) : null,
    files,
    totalMs: Math.round(performance.now() - started),
  };
}
