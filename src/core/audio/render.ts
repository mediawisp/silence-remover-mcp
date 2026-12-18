import type { TimeMap } from './timemap';

/**
 * Renders the edited ("result") audio from the untouched source. Preview playback and export both
 * call this one function, so what the user auditions is exactly what is exported (PRD 4.4).
 *
 * Fades are applied only where a cut creates a discontinuity: at the start of every kept range that
 * is preceded by removed material and at the end of every kept range that is followed by removed
 * material. They shape samples inside the kept ranges, so the duration never changes (no overlap
 * crossfade; PRD 5.2 step 5). Fades shrink to half of a short kept range.
 */

/** Raised-cosine gain for sample `k` (0-based) of a fade that is `length` frames long. */
export function fadeGain(k: number, length: number): number {
  return 0.5 * (1 - Math.cos((Math.PI * (k + 0.5)) / length));
}

export interface RenderPlan {
  timeMap: TimeMap;
  /** Requested fade length in source frames (before shortening for tiny ranges). */
  fadeFrames: number;
}

/**
 * Write result frames `[resultStart, resultStart + count)` for every channel into `out` starting at
 * `outOffset`. Frames past the end of the result are zero filled, and the number of real frames
 * written is returned. The function is stateless, so any chunking of the result timeline gives
 * identical samples.
 */
export function renderResult(source: readonly Float32Array[], plan: RenderPlan, resultStart: number, count: number, out: readonly Float32Array[], outOffset = 0): number {
  const { timeMap, fadeFrames } = plan;
  const total = timeMap.resultFrames;
  const start = Math.max(0, Math.min(total, Math.round(resultStart)));
  const end = Math.min(total, start + Math.max(0, Math.round(count)));
  const real = end - start;
  for (let c = 0; c < out.length; c++) out[c]!.fill(0, outOffset + real, outOffset + count);
  if (real <= 0) return 0;

  const frames = timeMap.sourceFrames;
  let idx = timeMap.keepIndexAtResult(start);
  let cursor = start;
  while (cursor < end && idx < timeMap.keep.length) {
    const range = timeMap.keep[idx]!;
    const rangeResultStart = timeMap.resultStarts[idx]!;
    const len = range.end - range.start;
    const inRange = cursor - rangeResultStart; // offset inside the kept range
    const take = Math.min(end - cursor, len - inRange);
    const prevEnd = idx > 0 ? timeMap.keep[idx - 1]!.end : 0;
    const fadeIn = range.start > prevEnd;
    const fadeOut = range.end < frames;
    const f = Math.min(Math.max(0, Math.round(fadeFrames)), Math.floor(len / 2));
    const srcFrom = range.start + inRange;
    const dstFrom = outOffset + (cursor - start);

    for (let c = 0; c < out.length; c++) {
      const src = source[Math.min(c, source.length - 1)]!;
      const dst = out[c]!;
      dst.set(src.subarray(srcFrom, srcFrom + take), dstFrom);
      if (f > 0) {
        if (fadeIn && inRange < f) {
          const upTo = Math.min(take, f - inRange);
          for (let i = 0; i < upTo; i++) dst[dstFrom + i]! *= fadeGain(inRange + i, f);
        }
        if (fadeOut && inRange + take > len - f) {
          const first = Math.max(0, len - f - inRange);
          for (let i = first; i < take; i++) {
            const posFromEnd = len - 1 - (inRange + i);
            dst[dstFrom + i]! *= fadeGain(posFromEnd, f);
          }
        }
      }
    }
    cursor += take;
    idx++;
  }
  return real;
}

/** Allocate-and-render helper for tests and small clips. */
export function renderAll(source: readonly Float32Array[], plan: RenderPlan): Float32Array[] {
  const out = source.map(() => new Float32Array(plan.timeMap.resultFrames));
  renderResult(source, plan, 0, plan.timeMap.resultFrames, out);
  return out;
}

/** Source passthrough chunk for the "Original" side of A/B preview. */
export function copySourceChunk(source: readonly Float32Array[], frames: number, start: number, count: number, out: readonly Float32Array[], outOffset = 0): number {
  const from = Math.max(0, Math.min(frames, Math.round(start)));
  const to = Math.min(frames, from + Math.max(0, Math.round(count)));
  const real = to - from;
  for (let c = 0; c < out.length; c++) {
    const src = source[Math.min(c, source.length - 1)]!;
    out[c]!.set(src.subarray(from, to), outOffset);
    out[c]!.fill(0, outOffset + real, outOffset + count);
  }
  return real;
}
