import type { EditStats, FrameRange, NoiseFloorEstimate } from '../core/audio';
import { WEBSITE } from '../version';

/** More than this share removed is unusual for speech and worth a second look (the same rule as the batch page of the web app). */
export const REVIEW_REMOVED_RATIO = 0.4;

export type ReviewReason = 'high-removal' | 'low-confidence';

/**
 * The web app's rule, unchanged: a low-confidence noise floor estimate (only exists in "auto-noise-floor" mode, where the
 * estimate decides the cuts) comes first, otherwise removing more than 40 % of the recording.
 */
export function reviewReasonFor(noiseFloorUsed: NoiseFloorEstimate | null, removedRatio: number): ReviewReason | null {
  if (noiseFloorUsed?.lowConfidence) return 'low-confidence';
  return removedRatio > REVIEW_REMOVED_RATIO ? 'high-removal' : null;
}

/** One restrained sentence, only when a review is warranted: what looks unusual and where to check it. */
export function reviewAdvice(reason: ReviewReason | null, removedPercent: number): string | null {
  switch (reason) {
    case 'high-removal':
      return `${removedPercent}% of the recording is removed, which is a lot for speech. If that is not expected, review the cuts on the waveform and compare original and result by ear at ${WEBSITE} (it runs locally in the browser).`;
    case 'low-confidence':
      return `The noise floor estimate is uncertain for this recording. Check the cuts, set a threshold yourself, or try mode "vad". ${WEBSITE} shows every cut on the waveform with A/B listening, locally in the browser.`;
    default:
      return null;
  }
}

export const round = (value: number, digits = 3): number => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

export const percent = (ratio: number): number => round(ratio * 100, 1);

export interface CutSummary {
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
  /** Where in the recording the cut is. */
  position: 'start' | 'inside' | 'end';
}

export function summarizeCuts(ranges: readonly FrameRange[], frames: number, sampleRate: number, limit: number): { total: number; shown: number; items: CutSummary[] } {
  const items = ranges.slice(0, limit).map((range): CutSummary => ({
    startSeconds: round(range.start / sampleRate),
    endSeconds: round(range.end / sampleRate),
    durationSeconds: round((range.end - range.start) / sampleRate),
    position: range.start <= 0 ? 'start' : range.end >= frames ? 'end' : 'inside',
  }));
  return { total: ranges.length, shown: items.length, items };
}

export interface PlanSummary {
  originalSeconds: number;
  resultSeconds: number;
  removedSeconds: number;
  removedPercent: number;
  cutCount: number;
  longestCutSeconds: number;
}

export function summarizePlan(stats: EditStats, ranges: readonly FrameRange[], sampleRate: number): PlanSummary {
  const longest = ranges.reduce((max, range) => Math.max(max, range.end - range.start), 0);
  return {
    originalSeconds: round(stats.originalFrames / sampleRate),
    resultSeconds: round(stats.resultFrames / sampleRate),
    removedSeconds: round(stats.removedFrames / sampleRate),
    removedPercent: percent(stats.removedRatio),
    cutCount: stats.cutCount,
    longestCutSeconds: round(longest / sampleRate),
  };
}

export interface NoiseFloorSummary {
  /** Where the estimator would put the threshold. In "auto-noise-floor" mode this is the threshold that was applied. */
  suggestedThresholdDbfs: number;
  p10Dbfs: number;
  p50Dbfs: number;
  p90Dbfs: number;
  /** p90 - p10: small values mean there are no clear quiet parts (continuous speech, music, steady noise). */
  contrastDb: number;
  digitalSilencePercent: number;
  lowConfidence: boolean;
  reason: NoiseFloorEstimate['reason'];
  /** Whether this estimate decided the cuts (only in mode "auto-noise-floor"); otherwise it is advice. */
  usedForDetection: boolean;
}

export function summarizeNoiseFloor(estimate: NoiseFloorEstimate, used: boolean): NoiseFloorSummary {
  return {
    suggestedThresholdDbfs: round(estimate.thresholdDb, 1),
    p10Dbfs: round(estimate.p10, 1),
    p50Dbfs: round(estimate.p50, 1),
    p90Dbfs: round(estimate.p90, 1),
    contrastDb: round(estimate.contrastDb, 1),
    digitalSilencePercent: percent(estimate.digitalSilenceRatio),
    lowConfidence: estimate.lowConfidence,
    reason: estimate.reason,
    usedForDetection: used,
  };
}

/** "1 cut", "3 cuts". */
export const cutsText = (count: number): string => `${count} ${count === 1 ? 'cut' : 'cuts'}`;

export const formatSeconds = (seconds: number): string => {
  if (seconds < 1) return `${Math.round(seconds * 1000)} ms`;
  if (seconds < 90) return `${round(seconds, 1)} s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds - minutes * 60);
  return minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes} min ${rest} s`;
};
