import { complementRanges, normalizeRanges } from './ranges';
import type { FrameRange } from './types';

/**
 * Bidirectional mapping between source frames and result frames for a given set of removed ranges.
 * Kept ranges are concatenated in order, so `resultStarts[i]` is the result frame at which kept
 * range `i` begins. Both directions are O(log n).
 */
export class TimeMap {
  readonly sourceFrames: number;
  readonly resultFrames: number;
  readonly keep: readonly FrameRange[];
  readonly resultStarts: Float64Array;

  constructor(sourceFrames: number, keep: readonly FrameRange[]) {
    this.sourceFrames = sourceFrames;
    this.keep = keep;
    this.resultStarts = new Float64Array(keep.length);
    let acc = 0;
    for (let i = 0; i < keep.length; i++) {
      this.resultStarts[i] = acc;
      acc += keep[i]!.end - keep[i]!.start;
    }
    this.resultFrames = acc;
  }

  static fromRemoved(sourceFrames: number, removed: readonly FrameRange[]): TimeMap {
    return new TimeMap(sourceFrames, complementRanges(normalizeRanges(removed, 0, sourceFrames), sourceFrames));
  }

  /** Index of the kept range containing the source frame, or -1 when the frame is removed. */
  keepIndexAtSource(frame: number): number {
    let lo = 0;
    let hi = this.keep.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const r = this.keep[mid]!;
      if (frame < r.start) hi = mid - 1;
      else if (frame >= r.end) lo = mid + 1;
      else return mid;
    }
    return -1;
  }

  /** Index of the kept range containing the result frame (clamped to the last range for the end). */
  keepIndexAtResult(frame: number): number {
    if (this.keep.length === 0) return -1;
    let lo = 0;
    let hi = this.keep.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.resultStarts[mid]! <= frame) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  isRemoved(sourceFrame: number): boolean {
    return this.keepIndexAtSource(sourceFrame) < 0;
  }

  /**
   * Source frame -> result frame. A removed frame maps to the result position where its cut sits
   * (the start of the next kept range), which is where a playhead should land when it crosses a cut.
   */
  sourceToResult(frame: number): number {
    if (this.keep.length === 0) return 0;
    const f = Math.min(Math.max(0, frame), this.sourceFrames);
    let lo = 0;
    let hi = this.keep.length - 1;
    let ans = this.keep.length; // first range whose end is > f
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.keep[mid]!.end > f) {
        ans = mid;
        hi = mid - 1;
      } else lo = mid + 1;
    }
    if (ans >= this.keep.length) return this.resultFrames;
    const r = this.keep[ans]!;
    return this.resultStarts[ans]! + Math.max(0, f - r.start);
  }

  /** Result frame -> source frame. The result end maps to the source end of the last kept range. */
  resultToSource(frame: number): number {
    if (this.keep.length === 0) return 0;
    if (frame >= this.resultFrames) return this.keep[this.keep.length - 1]!.end;
    const idx = this.keepIndexAtResult(Math.max(0, frame));
    return this.keep[idx]!.start + (Math.max(0, frame) - this.resultStarts[idx]!);
  }

  /** Result frames where a cut junction sits (start of every kept range after the first removal). */
  junctions(): number[] {
    const out: number[] = [];
    for (let i = 0; i < this.keep.length; i++) {
      const startsAfterRemoval = i > 0 ? this.keep[i]!.start > this.keep[i - 1]!.end : this.keep[i]!.start > 0;
      if (startsAfterRemoval) out.push(this.resultStarts[i]!);
    }
    return out;
  }
}
