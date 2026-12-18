/**
 * The programmatic API: the same engine the CLI and the MCP server run on. It is small on purpose and, in 0.x, may still
 * change between minor versions. Starting the MCP server is the job of the executable (`silence-remover-mcp mcp`), so
 * importing this module does not load the MCP SDK.
 */
export {
  BATCH_FILE_LIMIT,
  BITRATES,
  DEFAULT_BITRATE_KBPS,
  DEFAULT_MAX_CUTS,
  EngineError,
  MAX_CUTS_LIMIT,
  MODES,
  OPERATIONS,
  PRESET_IDS,
  REVIEW_REMOVED_RATIO,
  analyzeFile,
  batchRemoveSilence,
  describePresets,
  findFfmpeg,
  listBatchInputs,
  removeSilenceFile,
  resolveDetection,
} from './engine';
export type {
  AnalyzeRequest,
  AnalyzeResult,
  BatchFileResult,
  BatchRequest,
  BatchResult,
  CutSummary,
  DetectionOptions,
  EdlFormat,
  EngineContext,
  EngineErrorCode,
  FfmpegLookup,
  InputSummary,
  NoiseFloorSummary,
  OutputFormat,
  PlanReport,
  PlanSummary,
  ProgressEvent,
  RemoveRequest,
  RemoveResult,
  ResolvedDetection,
  ReviewReason,
  Settings,
  Stage,
  Timings,
} from './engine';
export { PACKAGE_NAME, VERSION, WEBSITE } from './version';
