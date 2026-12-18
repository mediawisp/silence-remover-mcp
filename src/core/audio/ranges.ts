import type { FrameRange } from './types';

/**
 * Integer half-open range algebra. Every function returns sorted, non-overlapping, non-adjacent,
 * non-empty ranges, so callers can rely on the canonical form.
 */

function clean(r: FrameRange, min: number, max: number): FrameRange | null {
  const start = Math.max(min, Math.round(r.start));
  const end = Math.min(max, Math.round(r.end));
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? { start, end } : null;
}

/** Clip to `[min, max)`, drop empty ranges, sort and merge overlapping or touching ranges. */
export function normalizeRanges(ranges: readonly FrameRange[], min = 0, max = Number.MAX_SAFE_INTEGER): FrameRange[] {
  const items: FrameRange[] = [];
  for (const r of ranges) {
    const c = clean(r, min, max);
    if (c) items.push(c);
  }
  items.sort((a, b) => a.start - b.start || a.end - b.end);
  const out: FrameRange[] = [];
  for (const r of items) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end) {
      if (r.end > last.end) last.end = r.end;
    } else {
      out.push({ start: r.start, end: r.end });
    }
  }
  return out;
}

export function unionRanges(a: readonly FrameRange[], b: readonly FrameRange[], min = 0, max = Number.MAX_SAFE_INTEGER): FrameRange[] {
  return normalizeRanges([...a, ...b], min, max);
}

/** `a` minus `b`. Both inputs are normalized first. */
export function subtractRanges(a: readonly FrameRange[], b: readonly FrameRange[]): FrameRange[] {
  const A = normalizeRanges(a);
  const B = normalizeRanges(b);
  const out: FrameRange[] = [];
  let j = 0;
  for (const r of A) {
    let cursor = r.start;
    while (j < B.length && B[j]!.end <= cursor) j++;
    let k = j;
    while (k < B.length && B[k]!.start < r.end) {
      const cut = B[k]!;
      if (cut.start > cursor) out.push({ start: cursor, end: cut.start });
      cursor = Math.max(cursor, cut.end);
      if (cursor >= r.end) break;
      k++;
    }
    if (cursor < r.end) out.push({ start: cursor, end: r.end });
  }
  return out;
}

export function intersectRanges(a: readonly FrameRange[], b: readonly FrameRange[]): FrameRange[] {
  const A = normalizeRanges(a);
  const B = normalizeRanges(b);
  const out: FrameRange[] = [];
  let i = 0;
  let j = 0;
  while (i < A.length && j < B.length) {
    const start = Math.max(A[i]!.start, B[j]!.start);
    const end = Math.min(A[i]!.end, B[j]!.end);
    if (end > start) out.push({ start, end });
    if (A[i]!.end < B[j]!.end) i++;
    else j++;
  }
  return out;
}

/** Everything in `[0, total)` that is not covered by `ranges`. */
export function complementRanges(ranges: readonly FrameRange[], total: number): FrameRange[] {
  return subtractRanges([{ start: 0, end: total }], normalizeRanges(ranges, 0, total));
}

export function totalLength(ranges: readonly FrameRange[]): number {
  let sum = 0;
  for (const r of ranges) sum += r.end - r.start;
  return sum;
}

export function rangesOverlap(a: FrameRange, b: FrameRange): boolean {
  return a.start < b.end && b.start < a.end;
}

export function containsFrame(ranges: readonly FrameRange[], frame: number): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = ranges[mid]!;
    if (frame < r.start) hi = mid - 1;
    else if (frame >= r.end) lo = mid + 1;
    else return true;
  }
  return false;
}

export function msToFrames(ms: number, sampleRate: number): number {
  return Math.max(0, Math.round((ms * sampleRate) / 1000));
}

export function framesToMs(frames: number, sampleRate: number): number {
  return (frames * 1000) / sampleRate;
}
