import { z } from 'zod';
import { LIMITS, PRESETS } from '../core/audio';
import {
  BATCH_FILE_LIMIT,
  BITRATES,
  DEFAULT_BITRATE_KBPS,
  DEFAULT_MAX_CUTS,
  MAX_CUTS_LIMIT,
  MODES,
  OPERATIONS,
  PRESET_IDS,
  type AnalyzeResult,
  type BatchResult,
  type RemoveResult,
} from '../engine';
import type { describePresets } from '../engine';

/**
 * What the tools accept and return. The descriptions are the only documentation an agent reads before calling a tool, so they
 * say what each value does in plain words, with units and ranges; every number in them is generated from the audio core, so
 * they cannot drift from what the code really enforces.
 */

const enumOf = <T extends string>(values: readonly T[]) => z.enum(values as [T, ...T[]]);

const range = (key: keyof typeof LIMITS): string => `${LIMITS[key].min} to ${LIMITS[key].max}`;
const between = (key: keyof typeof LIMITS) => z.number().min(LIMITS[key].min).max(LIMITS[key].max);

const presetList = PRESETS.map(
  ({ id, config }) => `"${id}": ${config.thresholdDbfs} dBFS, pauses of ${config.minSilenceMs} ms or more shortened to ${config.retainedPauseMs} ms`,
).join('; ');

const FORMATS = ['wav', 'mp3', 'm4a', 'flac'] as const;

/* ---------------------------------------------------------------------------------------------- */
/* Input                                                                                           */
/* ---------------------------------------------------------------------------------------------- */

/** The settings that decide where the cuts go; shared by analyze, remove and batch. */
const detectionShape = {
  preset: enumOf(PRESET_IDS).optional().describe(`Starting values for the settings below (default "natural-podcast"). ${presetList}. Any setting you pass overrides the preset.`),
  mode: enumOf(MODES)
    .optional()
    .describe(
      'How silence is found. "threshold" (default): anything quieter than thresholdDbfs; the fastest, for clean recordings. ' +
        '"auto-noise-floor": measures the recording\'s own noise floor and sets the threshold itself; for unknown or varying levels. ' +
        '"vad": a local speech model keeps only speech, so steady background noise or quiet music under the voice is cut too; slower (about 80x real time on a laptop), and not for music or sound effects you want to keep.',
    ),
  operation: enumOf(OPERATIONS)
    .optional()
    .describe(
      'What happens to a long pause. "shorten" (default): shorten it to retainedPauseMs. "remove": cut it out, keeping only paddingMs on each side. "trim-ends": only trim the silence at the start and end of the file.',
    ),
  thresholdDbfs: between('thresholdDbfs')
    .optional()
    .describe(`Level below which audio counts as silence, in dBFS (${range('thresholdDbfs')}); only used by mode "threshold". Higher cuts more (-35), lower cuts less (-45).`),
  minSilenceMs: between('minSilenceMs')
    .optional()
    .describe(`Shortest pause that gets cut, in milliseconds (${range('minSilenceMs')}).`),
  retainedPauseMs: between('retainedPauseMs')
    .optional()
    .describe(`How much of a long pause is kept when operation is "shorten", in milliseconds (${range('retainedPauseMs')}); never less than twice paddingMs.`),
  paddingMs: between('paddingMs')
    .optional()
    .describe(`Audio kept on each side of a cut so words are not clipped, in milliseconds (${range('paddingMs')}).`),
  fadeMs: between('fadeMs')
    .optional()
    .describe(`Length of the fade that smooths each cut, in milliseconds (${range('fadeMs')}).`),
  trimHead: z.boolean().optional().describe('Also cut the silence at the very start of the file (default true).'),
  trimTail: z.boolean().optional().describe('Also cut the silence at the very end of the file (default true).'),
  vadSensitivity: between('vadSensitivity')
    .optional()
    .describe(`Only for mode "vad", ${range('vadSensitivity')} (default 0.6). Higher keeps quieter or less certain speech (fewer cuts); lower cuts tighter.`),
};

const absolutePath = (what: string) => z.string().min(1).describe(`${what} Use an absolute path (a leading ~ is expanded).`);

const inputPath = absolutePath(
  'The audio or video file to process, for example /Users/me/Recordings/episode-12.wav. WAV is read directly; MP3, M4A, FLAC, OGG, Opus, AAC and video files (their audio track) need ffmpeg installed.',
);

const maxCuts = z
  .number()
  .int()
  .min(0)
  .max(MAX_CUTS_LIMIT)
  .optional()
  .describe(`How many cuts to list in the result, in time order (0 to ${MAX_CUTS_LIMIT}, default ${DEFAULT_MAX_CUTS}). The totals always cover every cut.`);

const edlFormat = (extra: string) =>
  enumOf(['json', 'csv'] as const)
    .optional()
    .describe(extra);

const includeFileName = z.boolean().optional().describe("Put the source file's name (not its path) into a JSON cut list. Default false, because cut lists tend to be shared.");

const outputFormat = enumOf(FORMATS)
  .optional()
  .describe(
    "Format for the default output name: wav, mp3, m4a or flac (MP3, M4A and FLAC need ffmpeg). Default: the input's own format when it can be written, otherwise wav. Ignored when outputPath is given.",
  );

const bitrate = z
  .literal(BITRATES)
  .optional()
  .describe(`Bit rate for MP3 and M4A output in kbit/s: ${BITRATES.join(', ')} (default ${DEFAULT_BITRATE_KBPS}).`);

export const analyzeInput = z.strictObject({
  inputPath,
  ...detectionShape,
  edlFormat: edlFormat('Also return the cut list (edit decision list) inline, as "json" (full detail) or "csv" (one row per cut). Nothing is written to disk.'),
  includeFileName,
  maxCuts,
});

export const removeInput = z.strictObject({
  inputPath,
  outputPath: absolutePath(
    'Where to write the result; the extension picks the format (.wav, .mp3, .m4a, .flac). Default: "<name>.trimmed.<ext>" next to the input. A file that already exists is never replaced: the call fails instead.',
  ).optional(),
  outputFormat,
  bitrateKbps: bitrate,
  ...detectionShape,
  edlPath: absolutePath('Also write the cut list to this file (.json or .csv). An existing file is never replaced.').optional(),
  edlFormat: edlFormat('Format of the cut list when edlPath has neither a .json nor a .csv extension.'),
  includeFileName,
  dryRun: z.boolean().optional().describe('Plan only: report what would happen and write no audio (the cut list is still written when edlPath is given).'),
  maxCuts,
});

export const batchInput = z.strictObject({
  inputPaths: z
    .array(z.string().min(1))
    .min(1)
    .max(BATCH_FILE_LIMIT)
    .optional()
    .describe(`The files to process, as absolute paths (up to ${BATCH_FILE_LIMIT}). Give this or inputDir.`),
  inputDir: absolutePath(
    'A folder: every audio or video file directly inside it is processed (sub-folders are not searched, files whose name ends in ".trimmed" are skipped). Give this or inputPaths.',
  ).optional(),
  extensions: z
    .array(z.string().min(1))
    .optional()
    .describe('With inputDir: only files with these extensions, for example ["wav", "mp3"]. Default: all common audio and video formats.'),
  outputDir: absolutePath(
    'Folder for the results (created when missing). Default: next to each input as "<name>.trimmed.<ext>". Results that already exist are skipped, never replaced.',
  ).optional(),
  outputFormat,
  bitrateKbps: bitrate,
  ...detectionShape,
  continueOnError: z.boolean().optional().describe('Keep going after a file fails (default true).'),
});

export const presetsInput = z.strictObject({});

/* ---------------------------------------------------------------------------------------------- */
/* Output                                                                                          */
/* ---------------------------------------------------------------------------------------------- */

const reviewReason = enumOf(['high-removal', 'low-confidence'] as const).nullable();

const planReport = {
  input: z.object({
    path: z.string(),
    container: z.string().describe('File type, for example wav, mp3, m4a, flac, ogg, mp4.'),
    codec: z.string(),
    decoder: enumOf(['native', 'ffmpeg'] as const).describe('"native" for PCM WAV read directly; "ffmpeg" when the local ffmpeg decoded it.'),
    durationSeconds: z.number(),
    sampleRate: z.number(),
    channels: z.number().describe('Channels that are processed (at most 2).'),
    sourceChannels: z.number().describe('Channels in the file; more than 2 are mixed down to stereo by ffmpeg.'),
    fileSizeBytes: z.number(),
  }),
  settings: z.object({
    preset: z.string().describe('The preset whose timing values the settings equal, otherwise "custom".'),
    basePreset: z.string(),
    mode: z.string(),
    operation: z.string(),
    thresholdDbfs: z.number().nullable().describe('Only in mode "threshold".'),
    minSilenceMs: z.number(),
    retainedPauseMs: z.number(),
    effectiveRetainedPauseMs: z.number().nullable().describe('What a shortened pause really keeps; only with operation "shorten".'),
    paddingMs: z.number(),
    fadeMs: z.number(),
    trimHead: z.boolean(),
    trimTail: z.boolean(),
    vadSensitivity: z.number().nullable().describe('Only in mode "vad".'),
  }),
  thresholdDbUsed: z.number().nullable().describe('The threshold that was applied, in dBFS. Null in mode "vad", which does not use one.'),
  noiseFloor: z.object({
    suggestedThresholdDbfs: z.number().describe('Where the estimator would put the threshold. In mode "auto-noise-floor" this is the threshold that was applied.'),
    p10Dbfs: z.number(),
    p50Dbfs: z.number(),
    p90Dbfs: z.number(),
    contrastDb: z.number().describe('p90 minus p10; small values mean there are no clear quiet parts (continuous speech, music, steady noise).'),
    digitalSilencePercent: z.number(),
    lowConfidence: z.boolean(),
    reason: enumOf(['ok', 'no-signal', 'low-contrast', 'non-stationary'] as const),
    usedForDetection: z.boolean().describe('True only in mode "auto-noise-floor", where the estimate decided the cuts; otherwise it is advice.'),
  }),
  speechPercent: z.number().nullable().describe('Share of the recording that is speech. Mode "vad" only.'),
  result: z.object({
    originalSeconds: z.number(),
    resultSeconds: z.number(),
    removedSeconds: z.number(),
    removedPercent: z.number(),
    cutCount: z.number(),
    longestCutSeconds: z.number(),
  }),
  cuts: z.object({
    total: z.number(),
    shown: z.number(),
    items: z.array(
      z.object({
        startSeconds: z.number(),
        endSeconds: z.number(),
        durationSeconds: z.number(),
        position: enumOf(['start', 'inside', 'end'] as const),
      }),
    ),
  }),
  needsReview: z.boolean().describe('True when more than 40% would be removed or the noise floor estimate is uncertain: tell the person and point them to the review advice.'),
  reviewReason,
  reviewAdvice: z.string().nullable(),
  warnings: z.array(z.string()),
};

const timings = z.object({
  decodeMs: z.number(),
  detectMs: z.number(),
  writeMs: z.number().nullable(),
  totalMs: z.number(),
  realtimeFactor: z.number().describe('Seconds of audio handled per second of work.'),
});

export const analyzeOutput = z.object({
  summary: z.string(),
  ...planReport,
  edl: z.object({ format: enumOf(['json', 'csv'] as const), content: z.string() }).optional(),
  timings,
});

export const removeOutput = z.object({
  summary: z.string(),
  ...planReport,
  dryRun: z.boolean(),
  outputPath: z.string().nullable().describe('The audio file that was written; null on a dry run.'),
  wouldWritePath: z.string().nullable().describe('On a dry run, where the audio would have gone.'),
  outputFormat: enumOf(FORMATS),
  outputBytes: z.number().nullable(),
  edlPath: z.string().nullable(),
  clippedSamples: z.number().describe('Samples hard-limited when converting to 16 bit (normally 0).'),
  timings,
});

const failure = z.object({ code: z.string(), message: z.string(), hint: z.string().optional() });

export const batchOutput = z.object({
  summary: z.string(),
  total: z.number(),
  done: z.number(),
  failed: z.number(),
  skipped: z.number().describe('Files whose output already existed; they were left alone.'),
  stoppedBecause: enumOf(['cancelled', 'error'] as const).nullable(),
  totalOriginalSeconds: z.number(),
  totalSavedSeconds: z.number(),
  needsReview: z.array(
    z.object({
      inputPath: z.string(),
      outputPath: z.string().optional(),
      reason: enumOf(['high-removal', 'low-confidence'] as const),
      removedPercent: z.number(),
    }),
  ),
  reviewAdvice: z.string().nullable(),
  files: z.array(
    z.object({
      inputPath: z.string(),
      status: enumOf(['done', 'failed', 'skipped'] as const),
      outputPath: z.string().optional(),
      originalSeconds: z.number().optional(),
      resultSeconds: z.number().optional(),
      removedSeconds: z.number().optional(),
      removedPercent: z.number().optional(),
      cuts: z.number().optional(),
      needsReview: z.boolean().optional(),
      reviewReason: reviewReason.optional(),
      warnings: z.array(z.string()).optional(),
      error: failure.optional(),
      reason: z.string().optional(),
    }),
  ),
  totalMs: z.number(),
});

const limit = z.object({ min: z.number(), max: z.number(), unit: z.string() });

export const presetsOutput = z.object({
  presets: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      thresholdDbfs: z.number(),
      minSilenceMs: z.number(),
      retainedPauseMs: z.number(),
      paddingMs: z.number(),
      fadeMs: z.number(),
    }),
  ),
  defaults: z.object({ preset: z.string(), mode: z.string(), operation: z.string(), trimHead: z.boolean(), trimTail: z.boolean(), vadSensitivity: z.number() }),
  limits: z.object({ thresholdDbfs: limit, minSilenceMs: limit, retainedPauseMs: limit, paddingMs: limit, fadeMs: limit, vadSensitivity: limit }),
  modes: z.array(z.object({ id: z.string(), name: z.string(), how: z.string(), useWhen: z.string(), avoidWhen: z.string(), speed: z.string() })),
  operations: z.array(z.object({ id: z.string(), description: z.string() })),
  review: z.object({ rule: z.string(), whatToDo: z.string() }),
  notThisTool: z.array(z.string()),
});

/* ---------------------------------------------------------------------------------------------- */
/* The engine's answers must always fit the schemas above (checked by the compiler)                */
/* ---------------------------------------------------------------------------------------------- */

type Assert<T extends true> = T;
type Fits<Value, Schema> = [Value] extends [Schema] ? true : false;

export type _AnalyzeFitsItsSchema = Assert<Fits<AnalyzeResult, z.infer<typeof analyzeOutput>>>;
export type _RemoveFitsItsSchema = Assert<Fits<RemoveResult, z.infer<typeof removeOutput>>>;
export type _BatchFitsItsSchema = Assert<Fits<BatchResult, z.infer<typeof batchOutput>>>;
export type _PresetsFitItsSchema = Assert<Fits<ReturnType<typeof describePresets>, z.infer<typeof presetsOutput>>>;
