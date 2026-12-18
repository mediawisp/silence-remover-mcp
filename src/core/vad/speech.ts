import { invertToSilence, type SilenceInterval } from '../audio/analysis';
import { SILERO_SAMPLE_RATE, SILERO_WINDOW } from './silero';

/**
 * From speech probabilities (one per 32 ms window) to the silence intervals the cut planner works with.
 *
 * The planner (`planAutoCuts`) already applies the minimum silence, the kept pause and the edge padding, exactly as
 * it does for the loudness-based modes, so this module only decides where speech is and where it is not.
 */

export const VAD_WINDOW_SECONDS = SILERO_WINDOW / SILERO_SAMPLE_RATE;

/** Speech shorter than this is treated as a click or a breath, not as something to keep apart. */
const MIN_SPEECH_WINDOWS = 2;
/** Gaps shorter than this inside speech (a stop consonant, a short breath) never split it. */
const MIN_GAP_WINDOWS = 3;

export interface SpeechThresholds {
  /** Probability at which speech starts. */
  enter: number;
  /** Probability below which speech ends (lower than `enter`, so one dip does not end a word). */
  exit: number;
}

/**
 * Sensitivity 0..1 to the two probabilities. Higher sensitivity keeps quieter and less certain speech (more is
 * kept, fewer cuts); 0.6, the default, gives the 0.5 / 0.35 pair Silero recommends.
 */
export function speechThresholds(sensitivity: number): SpeechThresholds {
  const s = Math.min(1, Math.max(0, Number.isFinite(sensitivity) ? sensitivity : 0.6));
  const enter = 0.8 - 0.5 * s;
  return { enter, exit: Math.max(0.05, enter - 0.15) };
}

export interface WindowRange {
  /** First window, inclusive. */
  start: number;
  /** One past the last window. */
  end: number;
}

/** Speech as ranges of windows: hysteresis on the probabilities, then short blips dropped and short gaps closed. */
export function speechWindowRanges(probabilities: ArrayLike<number>, sensitivity: number): WindowRange[] {
  const { enter, exit } = speechThresholds(sensitivity);
  const runs: WindowRange[] = [];
  let start = -1;
  for (let w = 0; w < probabilities.length; w += 1) {
    const p = probabilities[w]!;
    if (start < 0) {
      if (p >= enter) start = w;
    } else if (p < exit) {
      runs.push({ start, end: w });
      start = -1;
    }
  }
  if (start >= 0) runs.push({ start, end: probabilities.length });

  const merged: WindowRange[] = [];
  for (const run of runs) {
    const last = merged[merged.length - 1];
    if (last && run.start - last.end < MIN_GAP_WINDOWS) last.end = run.end;
    else merged.push({ ...run });
  }
  return merged.filter((range) => range.end - range.start >= MIN_SPEECH_WINDOWS);
}

/** Source frame at the start of a window (windows are 32 ms at any source rate). */
const frameAt = (window: number, sampleRate: number): number => Math.round((window * SILERO_WINDOW * sampleRate) / SILERO_SAMPLE_RATE);

/** Every stretch of the file without speech, as source-frame intervals (the planner applies the minimum length). */
export function speechSilenceIntervals(probabilities: ArrayLike<number>, frames: number, sampleRate: number, sensitivity: number): SilenceInterval[] {
  const speech = speechWindowRanges(probabilities, sensitivity).map((range) => ({
    startFrame: Math.min(frames, frameAt(range.start, sampleRate)),
    endFrame: Math.min(frames, frameAt(range.end, sampleRate)),
  }));
  return invertToSilence(speech, frames, 1);
}

export interface SpeechSummary {
  windows: number;
  /** Share of the file that is speech (0..1) at the given sensitivity. */
  speechShare: number;
}

export function summarizeSpeech(probabilities: ArrayLike<number>, sensitivity: number): SpeechSummary {
  const ranges = speechWindowRanges(probabilities, sensitivity);
  const speechWindows = ranges.reduce((sum, range) => sum + (range.end - range.start), 0);
  return { windows: probabilities.length, speechShare: probabilities.length === 0 ? 0 : speechWindows / probabilities.length };
}
