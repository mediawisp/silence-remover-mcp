import type { SilenceInterval } from './analysis';
import { msToFrames } from './ranges';
import type { DetectionConfig, Segment } from './types';

export interface PlanResult {
  cuts: Segment[];
  /** The whole recording is below the threshold: nothing is proposed because everything would go. */
  allSilent: boolean;
}

/**
 * Turn detected silence intervals into automatic cut suggestions (PRD 5.2 step 3).
 *
 * Inside a silence of length L the kept amount is `keep = min(L, max(retained, 2 x padding))` for
 * "shorten" and `min(L, 2 x padding)` for "remove"; the kept pause is split between the two sides and
 * only the middle `[start + keepLeft, end - keepRight)` is cut. The padding therefore always survives
 * on the speech side of a cut. Head and tail silences keep only the padding next to the speech.
 * Silences shorter than `minSilenceMs` were already dropped by detection, and a silence that has
 * nothing removable beyond what must be kept produces no cut.
 */
export function planAutoCuts(silences: readonly SilenceInterval[], config: DetectionConfig, sampleRate: number, frames: number): PlanResult {
  const padding = msToFrames(config.paddingMs, sampleRate);
  const retained = msToFrames(config.retainedPauseMs, sampleRate);
  const minSilence = msToFrames(config.minSilenceMs, sampleRate);
  const cuts: Segment[] = [];

  if (silences.length === 1 && silences[0]!.startFrame <= 0 && silences[0]!.endFrame >= frames) {
    return { cuts, allSilent: true };
  }

  for (const s of silences) {
    const length = s.endFrame - s.startFrame;
    if (length < minSilence) continue;
    const isHead = s.startFrame <= 0;
    const isTail = s.endFrame >= frames;

    if (isHead) {
      if (!config.trimHead) continue;
      const end = s.endFrame - padding;
      if (end > 0) cuts.push(makeCut(0, end, 'head', 'head-trim'));
      continue;
    }
    if (isTail) {
      if (!config.trimTail) continue;
      const start = s.startFrame + padding;
      if (frames > start) cuts.push(makeCut(start, frames, 'tail', 'tail-trim'));
      continue;
    }
    if (config.operation === 'trim-ends') continue;

    const keep = Math.min(length, config.operation === 'remove' ? 2 * padding : Math.max(retained, 2 * padding));
    const keepLeft = Math.floor(keep / 2);
    const keepRight = keep - keepLeft;
    const start = s.startFrame + keepLeft;
    const end = s.endFrame - keepRight;
    if (end > start) cuts.push(makeCut(start, end, 'silence', config.operation === 'remove' ? 'internal-remove' : 'internal-shorten'));
  }
  return { cuts, allSilent: false };
}

function makeCut(startFrame: number, endFrame: number, kind: Segment['kind'], reason: Segment['reason']): Segment {
  return { id: `a-${startFrame}-${endFrame}`, startFrame, endFrame, kind, origin: 'auto', reason };
}
