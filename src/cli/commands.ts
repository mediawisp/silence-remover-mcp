import { statSync } from 'node:fs';
import { arch, platform, totalmem } from 'node:os';
import type { Readable, Writable } from 'node:stream';
import {
  EngineError,
  INSTALL_HINT,
  MEMORY_ENV,
  SILERO_MODEL_SHA256,
  STAGE_TEXT,
  analyzeFile,
  batchRemoveSilence,
  defaultMemoryLimitBytes,
  describePresets,
  expandPath,
  findFfmpeg,
  formatBytes,
  loadSileroWeights,
  modelPath,
  removeSilenceFile,
  type EngineContext,
  type ProgressEvent,
} from '../engine';
import { VERSION } from '../version';
import { COMMON_FLAGS, DETECTION_FLAGS, UsageError, bitrate, detectionOptions, edlFormatOf, maxCuts, maxMemoryBytes, outputFormat, parse } from './args';
import { BIN, TOP_HELP, helpFor } from './help';
import { forCommandLine, renderAnalyze, renderBatch, renderPresets, renderRemove } from './render';

/** Everything a command touches outside itself, so tests can run commands without a terminal. */
export interface CliIo {
  stdin: Readable & { isTTY?: boolean };
  stdout: Writable;
  stderr: Writable & { isTTY?: boolean; columns?: number };
  env: NodeJS.ProcessEnv;
  /** Aborted by Ctrl+C or SIGTERM: running work stops cleanly and removes its temporary files. */
  signal?: AbortSignal | undefined;
}

export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;
export const EXIT_CANCELLED = 130;

const out = (io: CliIo, text: string): void => void io.stdout.write(text);
const err = (io: CliIo, text: string): void => void io.stderr.write(text);
const json = (io: CliIo, value: unknown): void => out(io, `${JSON.stringify(value, null, 2)}\n`);

/* ---------------------------------------------------------------------------------------------- */
/* Shared pieces                                                                                   */
/* ---------------------------------------------------------------------------------------------- */

/** One line on stderr that is rewritten as the work goes on; only on a terminal, so logs and pipes stay clean. */
class ProgressLine {
  private lastAt = 0;
  private shown = false;

  constructor(
    private readonly io: CliIo,
    private readonly enabled: boolean,
  ) {}

  readonly onProgress = (event: ProgressEvent): void => {
    if (!this.enabled) return;
    const now = Date.now();
    if (now - this.lastAt < 120) return;
    this.lastAt = now;
    const percent = event.fraction === null ? '' : ` ${Math.round(event.fraction * 100)}%`;
    const where = event.file ? `[${event.file.index + 1}/${event.file.count}] ${event.file.name}: ` : '';
    const columns = this.io.stderr.columns ?? 80;
    err(this.io, `\r\x1b[K${`${where}${STAGE_TEXT[event.stage]}${percent}`.slice(0, Math.max(10, columns - 1))}`);
    this.shown = true;
  };

  done(): void {
    if (this.shown) err(this.io, '\r\x1b[K');
    this.shown = false;
  }
}

const wantsProgress = (io: CliIo, values: { quiet?: boolean | undefined }): boolean => io.stderr.isTTY === true && values.quiet !== true;

function engineContext(io: CliIo, values: { 'max-memory-mb'?: string | undefined }, progress: ProgressLine): EngineContext {
  return { signal: io.signal, env: io.env, maxMemoryBytes: maxMemoryBytes(values['max-memory-mb']), onProgress: progress.onProgress };
}

function onePositional(positionals: readonly string[], command: string): string {
  if (positionals.length === 0) throw new UsageError(`${command} needs a file.`);
  if (positionals.length > 1) throw new UsageError(`${command} takes one file (got ${positionals.length}). Use "${BIN} batch" for many files.`);
  return positionals[0]!;
}

/** What the person sees for a failure, and the exit code. */
function reportFailure(io: CliIo, error: unknown, asJson: boolean): number {
  if (error instanceof UsageError) throw error;
  if (error instanceof EngineError && error.code === 'cancelled') {
    err(io, 'Cancelled. Nothing was left behind.\n');
    return EXIT_CANCELLED;
  }
  if (error instanceof EngineError) {
    // The same words on stderr and in the JSON error: both are this program's own output, so they name flags, not tool parameters.
    const message = forCommandLine(error.message);
    const hint = error.hint
      ? `${forCommandLine(error.hint)}${error.code === 'output-exists' ? ' Or pass --force to replace it (the input file is never replaced).' : ''}`
      : undefined;
    if (asJson) json(io, { error: { code: error.code, message, ...(hint ? { hint } : {}) } });
    err(io, `Error (${error.code}): ${message}\n`);
    if (hint) err(io, `${hint}\n`);
    return EXIT_FAILURE;
  }
  const detail = error instanceof Error ? error.message : String(error);
  if (asJson) json(io, { error: { code: 'internal', message: detail } });
  err(io, `Unexpected error: ${detail}\n`);
  if (io.env.MEDIAWISP_DEBUG && error instanceof Error && error.stack) err(io, `${error.stack}\n`);
  else err(io, 'Set MEDIAWISP_DEBUG=1 to see the details, and please report it at https://github.com/mediawisp/silence-remover-mcp/issues\n');
  return EXIT_FAILURE;
}

function showHelp(io: CliIo, command: string): number {
  out(io, helpFor(command) ?? TOP_HELP);
  return 0;
}

/* ---------------------------------------------------------------------------------------------- */
/* analyze                                                                                         */
/* ---------------------------------------------------------------------------------------------- */

const ANALYZE_FLAGS = {
  ...DETECTION_FLAGS,
  ...COMMON_FLAGS,
  edl: { type: 'string' },
  'edl-format': { type: 'string' },
  'include-file-name': { type: 'boolean' },
  'max-cuts': { type: 'string' },
  force: { type: 'boolean' },
} as const;

export async function analyzeCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const { values, positionals } = parse(argv, ANALYZE_FLAGS);
  if (values.help) return showHelp(io, 'analyze');
  const inputPath = onePositional(positionals, 'analyze');
  const request = {
    inputPath,
    ...detectionOptions(values),
    edlPath: values.edl,
    edlFormat: edlFormatOf(values['edl-format']),
    includeFileName: values['include-file-name'],
    maxCuts: maxCuts(values['max-cuts']),
    overwrite: values.force,
  };
  const progress = new ProgressLine(io, wantsProgress(io, values));
  try {
    const result = await analyzeFile(request, engineContext(io, values, progress));
    progress.done();
    if (values.json) json(io, result);
    else out(io, renderAnalyze(result, result.edlPath));
    return 0;
  } catch (error) {
    progress.done();
    return reportFailure(io, error, values.json === true);
  }
}

/* ---------------------------------------------------------------------------------------------- */
/* remove                                                                                          */
/* ---------------------------------------------------------------------------------------------- */

const REMOVE_FLAGS = {
  ...DETECTION_FLAGS,
  ...COMMON_FLAGS,
  output: { type: 'string', short: 'o' },
  format: { type: 'string' },
  bitrate: { type: 'string' },
  edl: { type: 'string' },
  'edl-format': { type: 'string' },
  'include-file-name': { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  force: { type: 'boolean' },
  'max-cuts': { type: 'string' },
} as const;

export async function removeCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const { values, positionals } = parse(argv, REMOVE_FLAGS);
  if (values.help) return showHelp(io, 'remove');
  const inputPath = onePositional(positionals, 'remove');
  if (values.output !== undefined && values.format !== undefined)
    throw new UsageError('--format only names the default output file; with -o, the extension of the output decides the format.');
  const request = {
    inputPath,
    ...detectionOptions(values),
    outputPath: values.output,
    outputFormat: outputFormat(values.format),
    bitrateKbps: bitrate(values.bitrate),
    edlPath: values.edl,
    edlFormat: edlFormatOf(values['edl-format']),
    includeFileName: values['include-file-name'],
    dryRun: values['dry-run'],
    overwrite: values.force,
    maxCuts: maxCuts(values['max-cuts']),
  };
  const progress = new ProgressLine(io, wantsProgress(io, values));
  try {
    const result = await removeSilenceFile(request, engineContext(io, values, progress));
    progress.done();
    if (values.json) json(io, result);
    else out(io, renderRemove(result));
    return 0;
  } catch (error) {
    progress.done();
    return reportFailure(io, error, values.json === true);
  }
}

/* ---------------------------------------------------------------------------------------------- */
/* batch                                                                                           */
/* ---------------------------------------------------------------------------------------------- */

const BATCH_FLAGS = {
  ...DETECTION_FLAGS,
  ...COMMON_FLAGS,
  'out-dir': { type: 'string' },
  ext: { type: 'string' },
  format: { type: 'string' },
  bitrate: { type: 'string' },
  'stop-on-error': { type: 'boolean' },
  force: { type: 'boolean' },
} as const;

function isDirectory(path: string): boolean {
  try {
    return statSync(expandPath(path)).isDirectory();
  } catch {
    return false;
  }
}

export async function batchCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const { values, positionals } = parse(argv, BATCH_FLAGS);
  if (values.help) return showHelp(io, 'batch');
  if (positionals.length === 0) throw new UsageError('batch needs a folder or a list of files.');
  const folders = positionals.filter(isDirectory);
  if (folders.length > 0 && positionals.length > 1) throw new UsageError('Give one folder, or a list of files, but not both.');
  const folder = folders[0];
  if (values.ext !== undefined && folder === undefined) throw new UsageError('--ext only applies when you give a folder.');
  const extensions = values.ext
    ?.split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const request = {
    ...(folder === undefined ? { inputPaths: [...positionals] } : { inputDir: folder }),
    ...(extensions && extensions.length > 0 ? { extensions } : {}),
    ...detectionOptions(values),
    outputDir: values['out-dir'],
    outputFormat: outputFormat(values.format),
    bitrateKbps: bitrate(values.bitrate),
    continueOnError: values['stop-on-error'] !== true,
    overwrite: values.force,
  };
  const progress = new ProgressLine(io, wantsProgress(io, values));
  try {
    const result = await batchRemoveSilence(request, engineContext(io, values, progress));
    progress.done();
    if (values.json) json(io, result);
    else out(io, renderBatch(result));
    if (result.stoppedBecause === 'cancelled') return EXIT_CANCELLED;
    return result.failed > 0 || result.stoppedBecause === 'error' ? EXIT_FAILURE : 0;
  } catch (error) {
    progress.done();
    return reportFailure(io, error, values.json === true);
  }
}

/* ---------------------------------------------------------------------------------------------- */
/* presets                                                                                         */
/* ---------------------------------------------------------------------------------------------- */

export function presetsCommand(argv: readonly string[], io: CliIo): number {
  const { values, positionals } = parse(argv, { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } as const);
  if (values.help) return showHelp(io, 'presets');
  if (positionals.length > 0) throw new UsageError('presets takes no arguments.');
  const info = describePresets();
  if (values.json) json(io, info);
  else out(io, renderPresets(info));
  return 0;
}

/* ---------------------------------------------------------------------------------------------- */
/* doctor                                                                                          */
/* ---------------------------------------------------------------------------------------------- */

const REQUIRED_NODE_MAJOR = 22;

export interface DoctorReport {
  version: string;
  node: { version: string; ok: boolean; required: string };
  platform: string;
  voiceModel: { ok: boolean; path: string | null; sha256: string; detail?: string };
  ffmpeg: { ok: boolean; ffmpeg?: string; ffprobe?: string; version?: string; detail?: string };
  memory: { totalBytes: number; limitBytes: number; limitFrom: 'default' | typeof MEMORY_ENV };
  network: string;
}

export async function doctorReport(env: NodeJS.ProcessEnv): Promise<DoctorReport> {
  const major = Number(process.versions.node.split('.')[0]);
  let voiceModel: DoctorReport['voiceModel'];
  try {
    const path = modelPath();
    loadSileroWeights(path);
    voiceModel = { ok: true, path, sha256: SILERO_MODEL_SHA256 };
  } catch (error) {
    voiceModel = { ok: false, path: null, sha256: SILERO_MODEL_SHA256, detail: error instanceof Error ? error.message : String(error) };
  }
  const lookup = await findFfmpeg(env);
  const ffmpeg: DoctorReport['ffmpeg'] = lookup.ok
    ? { ok: true, ffmpeg: lookup.tools.ffmpeg, ffprobe: lookup.tools.ffprobe, version: lookup.tools.version }
    : { ok: false, detail: lookup.detail };
  const fromEnv = Number(env[MEMORY_ENV]) >= 64;
  return {
    version: VERSION,
    node: { version: process.version, ok: major >= REQUIRED_NODE_MAJOR, required: `${REQUIRED_NODE_MAJOR} or newer` },
    platform: `${platform()} ${arch()}`,
    voiceModel,
    ffmpeg,
    memory: { totalBytes: totalmem(), limitBytes: defaultMemoryLimitBytes(env), limitFrom: fromEnv ? MEMORY_ENV : 'default' },
    network: 'none: this package makes no network requests and sends no telemetry',
  };
}

function renderDoctor(report: DoctorReport): string {
  const row = (state: 'ok' | 'warn' | 'FAIL' | 'info', label: string, text: string): string => `  ${state.padEnd(4)}  ${label.padEnd(12)} ${text}`;
  const lines = [
    `${BIN} ${report.version}`,
    '',
    row(report.node.ok ? 'ok' : 'FAIL', 'Node', `${report.node.version} (needs ${report.node.required})`),
    row('ok', 'Platform', report.platform),
    row(
      report.voiceModel.ok ? 'ok' : 'FAIL',
      'Voice model',
      report.voiceModel.ok ? `${report.voiceModel.path} (sha256 ${report.voiceModel.sha256.slice(0, 12)}...)` : (report.voiceModel.detail ?? 'unavailable'),
    ),
    row(report.ffmpeg.ok ? 'ok' : 'warn', 'ffmpeg', report.ffmpeg.ok ? `${report.ffmpeg.version} at ${report.ffmpeg.ffmpeg}` : (report.ffmpeg.detail ?? 'not found')),
    row(
      'info',
      'Memory',
      `up to ${formatBytes(report.memory.limitBytes)} for one file (${report.memory.limitFrom === 'default' ? `40% of ${formatBytes(report.memory.totalBytes)} RAM; change it with ${MEMORY_ENV}` : `from ${MEMORY_ENV}`})`,
    ),
    row('info', 'Network', report.network),
    '',
  ];
  if (report.ffmpeg.ok) lines.push('MP3, M4A, FLAC, OGG, Opus, AAC and video files can be read, and MP3, M4A and FLAC written.');
  else lines.push('WAV files work without ffmpeg. For other formats install it:', `  ${INSTALL_HINT}`);
  return `${lines.join('\n')}\n`;
}

export async function doctorCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const { values, positionals } = parse(argv, { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } as const);
  if (values.help) return showHelp(io, 'doctor');
  if (positionals.length > 0) throw new UsageError('doctor takes no arguments.');
  const report = await doctorReport(io.env);
  if (values.json) json(io, report);
  else out(io, renderDoctor(report));
  return report.node.ok && report.voiceModel.ok ? 0 : EXIT_FAILURE;
}

/* ---------------------------------------------------------------------------------------------- */
/* mcp                                                                                             */
/* ---------------------------------------------------------------------------------------------- */

export async function mcpCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const { values, positionals } = parse(argv, { 'max-memory-mb': { type: 'string' }, help: { type: 'boolean', short: 'h' } } as const);
  if (values.help) return showHelp(io, 'mcp');
  if (positionals.length > 0) throw new UsageError('mcp takes no arguments.');
  const limit = maxMemoryBytes(values['max-memory-mb']);
  if (io.stdin.isTTY) {
    err(io, `${BIN} ${VERSION}: MCP server on stdin/stdout, waiting for an MCP client (an AI tool such as Claude Desktop, Cursor or Codex).\n`);
    err(io, `This is not meant to be used by hand: add it to the tool's MCP configuration (see "${BIN} mcp --help"). Press Ctrl+C to stop.\n`);
  }
  // Loaded only now: the other commands do not need the MCP SDK, and starting them should not pay for it.
  const { startStdioServer } = await import('../mcp/server');
  const server = await startStdioServer({ stdin: io.stdin, stdout: io.stdout, env: io.env, maxMemoryBytes: limit });
  const stop = (): void => void server.close();
  if (io.signal?.aborted) stop();
  else io.signal?.addEventListener('abort', stop, { once: true });
  await server.closed;
  return 0;
}
