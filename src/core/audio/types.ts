/**
 * Core data model. Source-sample-frame integers are the single source of truth and every range is
 * half-open `[start, end)` (PRD 5.1). Nothing in `src/core/audio` may touch the DOM, the network,
 * React or any payment code.
 */

export const ALGORITHM_VERSION = 'sr-1.0.0';
export const EDL_SCHEMA_VERSION = 1;

/** Half-open range of source (or result) sample frames: `start <= frame < end`. */
export interface FrameRange {
  start: number;
  end: number;
}

export type DetectionMode = 'threshold' | 'auto-noise-floor' | 'vad';
/** shorten = keep a short pause, remove = delete the pause except padding, trim-ends = only head/tail. */
export type CutOperation = 'shorten' | 'remove' | 'trim-ends';

export interface DetectionConfig {
  mode: DetectionMode;
  operation: CutOperation;
  /** RMS threshold in dBFS, -70..-15. In auto mode this is the value the estimator proposed (and the user may override). */
  thresholdDbfs: number;
  /** Shortest silence that is acted upon, 100..5000 ms. */
  minSilenceMs: number;
  /** Total pause kept inside a shortened silence, 0..1000 ms. */
  retainedPauseMs: number;
  /** Protected boundary kept on the speech side of every cut, 0..300 ms. */
  paddingMs: number;
  /** Fade applied at each cut junction, 0..20 ms. */
  fadeMs: number;
  trimHead: boolean;
  trimTail: boolean;
  /** 0..1, higher protects soft speech more (lower speech-probability threshold). Only used by VAD mode. */
  vadSensitivity: number;
  algorithmVersion: string;
}

export type SegmentKind = 'silence' | 'head' | 'tail' | 'manual' | 'protected';
export type SegmentOrigin = 'auto' | 'manual';
/** Machine readable reasons, formatted into text by the UI layer (i18n). */
export type SegmentReason = 'internal-shorten' | 'internal-remove' | 'head-trim' | 'tail-trim' | 'manual-remove' | 'manual-protect' | 'restored-cut';

export interface Segment {
  id: string;
  startFrame: number;
  endFrame: number;
  kind: SegmentKind;
  origin: SegmentOrigin;
  confidence?: number;
  reason: SegmentReason;
}

export interface EditDecisionList {
  schemaVersion: typeof EDL_SCHEMA_VERSION;
  sampleRate: number;
  frames: number;
  channels: number;
  config: DetectionConfig;
  removeRanges: FrameRange[];
  protectedRanges: FrameRange[];
  revision: number;
}

export type ExportFormat = 'wav' | 'mp3';
export interface ExportConfig {
  format: ExportFormat;
  /** Output sample rate, or 'source' to keep the source rate. */
  sampleRate: number | 'source';
  channels: 'source' | 1;
  /** Only for WAV; 16 is the only depth with a verified encoder. */
  bitDepth: 16;
  /** Only for MP3, constant bitrate in kbps. */
  bitrateKbps: 128 | 192 | 256 | 320;
  /** Metadata is never copied by default (privacy). */
  metadataPolicy: 'none';
}

/** Planar PCM view used across the core. All channels share the same length. */
export interface PcmSource {
  sampleRate: number;
  channels: Float32Array[];
  frames: number;
}

/** Thrown by core code for invalid input that the UI must show as a readable message. */
export class CoreError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CoreError';
    this.code = code;
  }
}
