import { LIMITS } from './config';

/** ~20 ms analysis windows, non-overlapping; the last window may be shorter (PRD 5.2). */
export const WINDOW_MS = 20;
/** Explicit floor so digital silence has a defined level instead of -Infinity. */
export const DB_FLOOR = -120;
/** Silence is entered below the threshold and only left once a window reaches threshold + this (PRD 5.2). */
export const HYSTERESIS_DB = 3;
const EPSILON = 10 ** (DB_FLOOR / 20);

export function windowFrames(sampleRate: number): number {
  return Math.max(1, Math.round((sampleRate * WINDOW_MS) / 1000));
}

export function windowCount(frames: number, sampleRate: number): number {
  return Math.ceil(frames / windowFrames(sampleRate));
}

export function linearToDb(linear: number): number {
  return Math.max(DB_FLOOR, 20 * Math.log10(Math.max(linear, EPSILON)));
}

export function dbToLinear(db: number): number {
  return 10 ** (db / 20);
}

/**
 * dBFS of windows `[startWindow, endWindow)` written into `out[outOffset...]`.
 * Per window we compute the RMS of every channel and keep the LOUDEST channel, so material that is
 * loud but out of phase between channels is never mistaken for silence (a mono sum would cancel it).
 * Non-finite samples count as 0. Callers may split the work in blocks (and yield between them).
 */
export function computeWindowDb(
  channels: readonly Float32Array[],
  frames: number,
  sampleRate: number,
  startWindow: number,
  endWindow: number,
  out: Float32Array,
  outOffset = 0,
): void {
  const win = windowFrames(sampleRate);
  for (let w = startWindow; w < endWindow; w++) {
    const from = w * win;
    const to = Math.min(frames, from + win);
    const n = to - from;
    let maxRms = 0;
    if (n > 0) {
      for (let c = 0; c < channels.length; c++) {
        const data = channels[c]!;
        let sum = 0;
        for (let i = from; i < to; i++) {
          const v = data[i]!;
          // `v - v === 0` is false for NaN and +-Infinity, which are treated as silence.
          if (v - v === 0) sum += v * v;
        }
        const rms = Math.sqrt(sum / n);
        if (rms > maxRms) maxRms = rms;
      }
    }
    out[outOffset + w - startWindow] = linearToDb(maxRms);
  }
}

export interface SilenceInterval {
  startFrame: number;
  endFrame: number;
}

export interface SilenceDetectionOptions {
  sampleRate: number;
  frames: number;
  thresholdDb: number;
  minSilenceFrames: number;
  hysteresisDb?: number;
}

/**
 * Hysteresis state machine over per-window levels. The returned intervals are aligned to window
 * boundaries and only the ones lasting at least `minSilenceFrames` survive.
 */
export function detectSilenceIntervals(windowDb: ArrayLike<number>, options: SilenceDetectionOptions): SilenceInterval[] {
  const { sampleRate, frames, thresholdDb, minSilenceFrames } = options;
  const exitDb = thresholdDb + (options.hysteresisDb ?? HYSTERESIS_DB);
  const win = windowFrames(sampleRate);
  const out: SilenceInterval[] = [];
  let inSilence = false;
  let start = 0;
  for (let w = 0; w < windowDb.length; w++) {
    const db = windowDb[w]!;
    if (!inSilence) {
      if (db < thresholdDb) {
        inSilence = true;
        start = w * win;
      }
    } else if (db >= exitDb) {
      inSilence = false;
      const end = w * win;
      if (end - start >= minSilenceFrames) out.push({ startFrame: start, endFrame: end });
    }
  }
  if (inSilence && frames - start >= minSilenceFrames) out.push({ startFrame: start, endFrame: frames });
  return out;
}

/** Turn a per-frame boolean-ish speech decision into silence intervals (used by VAD adapters). */
export function invertToSilence(speech: readonly { startFrame: number; endFrame: number }[], frames: number, minSilenceFrames: number): SilenceInterval[] {
  const out: SilenceInterval[] = [];
  let cursor = 0;
  for (const s of speech) {
    if (s.startFrame - cursor >= minSilenceFrames) out.push({ startFrame: cursor, endFrame: s.startFrame });
    cursor = Math.max(cursor, s.endFrame);
  }
  if (frames - cursor >= minSilenceFrames) out.push({ startFrame: cursor, endFrame: frames });
  return out;
}

export interface NoiseFloorEstimate {
  /** Threshold proposed for the recording, already clamped to the allowed range. */
  thresholdDb: number;
  p10: number;
  p50: number;
  p90: number;
  /** p90 - p10; small values mean "no clear quiet parts" (continuous speech, music, steady noise). */
  contrastDb: number;
  /** Share of windows that are pure digital silence. */
  digitalSilenceRatio: number;
  lowConfidence: boolean;
  reason: 'ok' | 'no-signal' | 'low-contrast' | 'non-stationary';
}

const HIST_MIN = DB_FLOOR;
const HIST_BIN = 0.25;
const HIST_BINS = Math.ceil(-HIST_MIN / HIST_BIN) + 1;
const ACTIVE_FLOOR_DB = -100;

function quantileFromHistogram(hist: Uint32Array, total: number, q: number): number {
  const target = q * (total - 1);
  let acc = 0;
  for (let i = 0; i < hist.length; i++) {
    acc += hist[i]!;
    if (acc > target) return HIST_MIN + i * HIST_BIN;
  }
  return 0;
}

/**
 * Robust noise floor estimate from window levels (PRD 5.3): percentiles of the non-digital-silent
 * windows. A threshold of p10 + min(8 dB, 35% of the contrast) sits just above the noise floor. When
 * the recording has too little contrast we deliberately move the threshold BELOW p10 so very little
 * is removed. A global p10 is also conservative for non-stationary noise because the quietest
 * regime sets the floor; strong variation between 10 s blocks is reported through `lowConfidence`.
 */
export function estimateNoiseFloor(windowDb: ArrayLike<number>, sampleRate: number): NoiseFloorEstimate {
  const hist = new Uint32Array(HIST_BINS);
  let active = 0;
  let digital = 0;
  for (let i = 0; i < windowDb.length; i++) {
    const v = windowDb[i]!;
    if (v <= ACTIVE_FLOOR_DB) {
      digital++;
      continue;
    }
    hist[Math.min(HIST_BINS - 1, Math.max(0, Math.round((v - HIST_MIN) / HIST_BIN)))]!++;
    active++;
  }
  const digitalSilenceRatio = windowDb.length > 0 ? digital / windowDb.length : 1;
  const clamp = (v: number) => Math.min(LIMITS.thresholdDbfs.max, Math.max(LIMITS.thresholdDbfs.min, v));
  if (active < 10) {
    return { thresholdDb: clamp(-40), p10: DB_FLOOR, p50: DB_FLOOR, p90: DB_FLOOR, contrastDb: 0, digitalSilenceRatio, lowConfidence: true, reason: 'no-signal' };
  }
  const p10 = quantileFromHistogram(hist, active, 0.1);
  const p50 = quantileFromHistogram(hist, active, 0.5);
  const p90 = quantileFromHistogram(hist, active, 0.9);
  const contrastDb = p90 - p10;

  // Non-stationarity: spread of the per-10s floor.
  const blockWindows = Math.max(10, Math.round(10_000 / WINDOW_MS));
  void sampleRate;
  const floors: number[] = [];
  for (let start = 0; start < windowDb.length; start += blockWindows) {
    const vals: number[] = [];
    for (let i = start; i < Math.min(windowDb.length, start + blockWindows); i++) {
      const v = windowDb[i]!;
      if (v > ACTIVE_FLOOR_DB) vals.push(v);
    }
    if (vals.length >= blockWindows / 2) {
      vals.sort((a, b) => a - b);
      floors.push(vals[Math.floor(vals.length * 0.1)]!);
    }
  }
  const floorSpread = floors.length >= 2 ? Math.max(...floors) - Math.min(...floors) : 0;

  if (contrastDb < 18) {
    return { thresholdDb: clamp(p10 - 2), p10, p50, p90, contrastDb, digitalSilenceRatio, lowConfidence: true, reason: 'low-contrast' };
  }
  const thresholdDb = clamp(p10 + Math.min(8, 0.35 * contrastDb));
  const nonStationary = floorSpread > 12;
  return { thresholdDb, p10, p50, p90, contrastDb, digitalSilenceRatio, lowConfidence: nonStationary, reason: nonStationary ? 'non-stationary' : 'ok' };
}
