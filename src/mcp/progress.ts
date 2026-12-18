import { STAGE_TEXT, type ProgressEvent, type Stage } from '../engine';

/** Progress is reported on a 0..1000 scale: finer than a percent, and whole numbers keep the notifications small. */
export const PROGRESS_TOTAL = 1000;

type Band = readonly [from: number, to: number];

/** Which part of the whole job each stage of the engine covers. Only the shape matters: the bar has to move forward, never back. */
export type Bands = Record<Stage, Band>;

/** Analysis has no writing step, so detection (the long part, especially with voice detection) takes the rest. */
export const ANALYZE_BANDS: Bands = {
  decoding: [0, 0.1],
  reading: [0.1, 0.2],
  detecting: [0.2, 1],
  writing: [1, 1],
  encoding: [1, 1],
};

export const REMOVE_BANDS: Bands = {
  decoding: [0, 0.08],
  reading: [0.08, 0.16],
  detecting: [0.16, 0.8],
  writing: [0.8, 0.95],
  encoding: [0.95, 1],
};

/** Hands one notification to the transport. Never throws and never waits: a progress update must not be able to fail a job. */
export type ProgressSink = (progress: number, total: number, message: string) => void;

/** At most this often, apart from the final update. Hosts only need a heartbeat; a flood of tiny updates is noise. */
export const DEFAULT_PROGRESS_INTERVAL_MS = 250;

/**
 * Turns the engine's stage events into throttled, strictly increasing progress numbers. The spec requires `progress` to grow
 * with every notification, so anything that would not move the bar forward is dropped.
 */
export function createProgress(
  sink: ProgressSink | null,
  bands: Bands,
  minIntervalMs: number = DEFAULT_PROGRESS_INTERVAL_MS,
  now: () => number = Date.now,
): (event: ProgressEvent) => void {
  if (sink === null) return () => undefined;
  let last = -1;
  let lastAt = Number.NEGATIVE_INFINITY;
  return (event) => {
    const [from, to] = bands[event.stage];
    let overall = from + (to - from) * (event.fraction ?? 0);
    // A batch runs the same job once per file: the bar spans all of them.
    if (event.file) overall = (event.file.index + overall) / event.file.count;
    const value = Math.min(PROGRESS_TOTAL, Math.max(0, Math.round(overall * PROGRESS_TOTAL)));
    if (value <= last) return;
    const at = now();
    if (value < PROGRESS_TOTAL && at - lastAt < minIntervalMs) return;
    last = value;
    lastAt = at;
    try {
      sink(value, PROGRESS_TOTAL, event.message ?? STAGE_TEXT[event.stage]);
    } catch {
      // The connection may be closing; the job itself carries on (or is cancelled by the close).
    }
  };
}
