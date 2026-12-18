import { describe, expect, it } from 'vitest';
import {
  TimeMap,
  acceptAllCuts,
  addManualRemoval,
  addProtection,
  adjustAutoCut,
  applyDetection,
  buildEdl,
  computeStats,
  configFromPreset,
  createEditState,
  edlToCsv,
  edlToJson,
  fadeGain,
  isCutRestored,
  mergeSegments,
  removeManualSegment,
  renderAll,
  renderResult,
  requestDetection,
  resolveKeepRanges,
  resolveRemoveRanges,
  restoreAllCuts,
  splitSegment,
  toggleAutoCut,
  type EditState,
  type Segment,
} from '@/core/audio';

const FRAMES = 1000;
const mkState = () => createEditState({ sampleRate: 1000, frames: FRAMES, channels: 1 });
const cut = (start: number, end: number): Segment => ({ id: `a-${start}-${end}`, startFrame: start, endFrame: end, kind: 'silence', origin: 'auto', reason: 'internal-shorten' });

function withAuto(cuts: Segment[]): EditState {
  const { state, token } = requestDetection(mkState());
  return applyDetection(state, token, cuts).state;
}

describe('edit decision list', () => {
  it('derives removals as (auto + manual) - protected and exposes keep ranges as the complement', () => {
    let s = withAuto([cut(100, 300), cut(600, 700)]);
    s = addManualRemoval(s, { start: 800, end: 900 });
    expect(resolveRemoveRanges(s)).toEqual([
      { start: 100, end: 300 },
      { start: 600, end: 700 },
      { start: 800, end: 900 },
    ]);
    s = addProtection(s, { start: 150, end: 200 });
    expect(resolveRemoveRanges(s)).toEqual([
      { start: 100, end: 150 },
      { start: 200, end: 300 },
      { start: 600, end: 700 },
      { start: 800, end: 900 },
    ]);
    const keep = resolveKeepRanges(s);
    expect(keep[0]).toEqual({ start: 0, end: 100 });
    expect(keep.at(-1)).toEqual({ start: 900, end: FRAMES });
  });

  it('protection beats automatic deletion even when detection runs again', () => {
    let s = withAuto([cut(100, 300)]);
    s = addProtection(s, { start: 100, end: 300 });
    const { state, token } = requestDetection(s);
    const again = applyDetection(state, token, [cut(100, 300), cut(500, 600)]);
    expect(again.applied).toBe(true);
    expect(again.conflicts).toBe(1);
    expect(resolveRemoveRanges(again.state)).toEqual([{ start: 500, end: 600 }]);
  });

  it('latest manual action wins: a manual removal trims overlapping protections and vice versa', () => {
    let s = addProtection(mkState(), { start: 100, end: 400 });
    s = addManualRemoval(s, { start: 200, end: 300 });
    expect(resolveRemoveRanges(s)).toEqual([{ start: 200, end: 300 }]);
    s = addProtection(s, { start: 250, end: 280 });
    expect(resolveRemoveRanges(s)).toEqual([
      { start: 200, end: 250 },
      { start: 280, end: 300 },
    ]);
  });

  it('discards stale detection results by token', () => {
    const first = requestDetection(mkState());
    const second = requestDetection(first.state);
    const stale = applyDetection(second.state, first.token, [cut(100, 200)]);
    expect(stale.applied).toBe(false);
    expect(resolveRemoveRanges(stale.state)).toEqual([]);
    const fresh = applyDetection(second.state, second.token, [cut(300, 400)]);
    expect(fresh.applied).toBe(true);
    expect(resolveRemoveRanges(fresh.state)).toEqual([{ start: 300, end: 400 }]);
  });

  it('keep/remove toggle of a suggestion is reversible and survives re-detection', () => {
    let s = withAuto([cut(100, 300), cut(600, 700)]);
    s = toggleAutoCut(s, 'a-100-300');
    expect(isCutRestored(s, s.autoCuts[0]!)).toBe(true);
    expect(resolveRemoveRanges(s)).toEqual([{ start: 600, end: 700 }]);
    s = toggleAutoCut(s, 'a-100-300');
    expect(resolveRemoveRanges(s)).toEqual([
      { start: 100, end: 300 },
      { start: 600, end: 700 },
    ]);
    s = toggleAutoCut(s, 'a-600-700');
    const r = requestDetection(s);
    const again = applyDetection(r.state, r.token, [cut(100, 300), cut(600, 700)]).state;
    expect(resolveRemoveRanges(again)).toEqual([{ start: 100, end: 300 }]);
  });

  it('restore all and accept all', () => {
    let s = withAuto([cut(100, 300), cut(600, 700)]);
    s = restoreAllCuts(s);
    expect(resolveRemoveRanges(s)).toEqual([]);
    s = acceptAllCuts(s);
    expect(resolveRemoveRanges(s)).toHaveLength(2);
  });

  it('adjusting a suggestion converts it to a manual removal and restores the freed part', () => {
    let s = withAuto([cut(100, 300)]);
    s = adjustAutoCut(s, 'a-100-300', { start: 150, end: 250 });
    expect(resolveRemoveRanges(s)).toEqual([{ start: 150, end: 250 }]);
    s = adjustAutoCut(addManualRemoval(withAuto([cut(100, 300)]), { start: 0, end: 10 }), 'a-100-300', { start: 90, end: 310 });
    expect(resolveRemoveRanges(s)).toContainEqual({ start: 90, end: 310 });
  });

  it('splits and merges suggestions', () => {
    let s = withAuto([cut(100, 300)]);
    s = splitSegment(s, 'a-100-300', 200);
    expect(s.autoCuts.map((c) => [c.startFrame, c.endFrame])).toEqual([
      [100, 200],
      [200, 300],
    ]);
    expect(resolveRemoveRanges(s)).toEqual([{ start: 100, end: 300 }]);
    s = toggleAutoCut(s, 'a-100-200');
    expect(resolveRemoveRanges(s)).toEqual([{ start: 200, end: 300 }]);
    s = mergeSegments(withAuto([cut(100, 200), cut(300, 400)]), ['a-100-200', 'a-300-400']);
    expect(resolveRemoveRanges(s)).toEqual([{ start: 100, end: 400 }]);
  });

  it('removing a manual decision works and unknown ids are ignored', () => {
    let s = addManualRemoval(mkState(), { start: 10, end: 20 });
    const id = s.manualRemovals[0]!.id;
    expect(removeManualSegment(s, 'nope')).toBe(s);
    s = removeManualSegment(s, id);
    expect(resolveRemoveRanges(s)).toEqual([]);
  });

  it('empty result is representable and stats match the final decisions', () => {
    const s = addManualRemoval(mkState(), { start: 0, end: FRAMES });
    const stats = computeStats(s);
    expect(stats.resultFrames).toBe(0);
    expect(stats.removedRatio).toBe(1);
    const s2 = addManualRemoval(withAuto([cut(100, 300)]), { start: 250, end: 400 });
    const st = computeStats(s2);
    expect(st.removedFrames).toBe(300);
    expect(st.cutCount).toBe(1);
    expect(st.originalFrames - st.removedFrames).toBe(st.resultFrames);
  });

  it('clips out-of-range and ignores empty manual ranges', () => {
    const s = addManualRemoval(mkState(), { start: -50, end: 20 });
    expect(resolveRemoveRanges(s)).toEqual([{ start: 0, end: 20 }]);
    expect(addManualRemoval(mkState(), { start: 30, end: 30 }).edits).toBe(0);
  });
});

describe('time map', () => {
  const map = TimeMap.fromRemoved(1000, [
    { start: 100, end: 200 },
    { start: 500, end: 800 },
  ]);

  it('keeps the totals consistent', () => {
    expect(map.resultFrames).toBe(600);
    expect(map.keep).toEqual([
      { start: 0, end: 100 },
      { start: 200, end: 500 },
      { start: 800, end: 1000 },
    ]);
  });

  it('maps source to result including positions inside removed ranges', () => {
    const cases: [number, number][] = [
      [0, 0],
      [99, 99],
      [100, 100],
      [150, 100],
      [200, 100],
      [201, 101],
      [499, 399],
      [500, 400],
      [799, 400],
      [800, 400],
      [999, 599],
      [1000, 600],
    ];
    for (const [src, res] of cases) expect(map.sourceToResult(src), `source ${src}`).toBe(res);
  });

  it('maps result to source and round-trips every kept frame', () => {
    expect(map.resultToSource(100)).toBe(200);
    expect(map.resultToSource(399)).toBe(499);
    expect(map.resultToSource(400)).toBe(800);
    expect(map.resultToSource(600)).toBe(1000);
    for (let src = 0; src < 1000; src++) {
      if (map.isRemoved(src)) continue;
      expect(map.resultToSource(map.sourceToResult(src))).toBe(src);
    }
  });

  it('lists junctions where a cut sits', () => {
    expect(map.junctions()).toEqual([100, 400]);
    expect(TimeMap.fromRemoved(1000, [{ start: 0, end: 100 }]).junctions()).toEqual([0]);
  });

  it('handles empty keep and no removal', () => {
    const empty = TimeMap.fromRemoved(100, [{ start: 0, end: 100 }]);
    expect(empty.resultFrames).toBe(0);
    expect(empty.sourceToResult(50)).toBe(0);
    const none = TimeMap.fromRemoved(100, []);
    expect(none.resultFrames).toBe(100);
    expect(none.junctions()).toEqual([]);
  });
});

describe('rendering and fades', () => {
  const dc = (n: number) => new Float32Array(n).fill(1);

  it('output length equals the EDL result length (fades never change the duration)', () => {
    const map = TimeMap.fromRemoved(1000, [
      { start: 100, end: 200 },
      { start: 500, end: 800 },
    ]);
    const out = renderAll([dc(1000)], { timeMap: map, fadeFrames: 20 });
    expect(out[0]!.length).toBe(600);
  });

  it('fades only at cut junctions, not at the untouched file start and end', () => {
    const map = TimeMap.fromRemoved(1000, [{ start: 400, end: 600 }]);
    const [out] = renderAll([dc(1000)], { timeMap: map, fadeFrames: 10 });
    expect(out![0]).toBe(1); // file start untouched
    expect(out![799]).toBe(1); // file end untouched
    // end of first kept range (result frame 399) fades out, start of the next (400) fades in
    expect(out![399]).toBeCloseTo(fadeGain(0, 10), 6);
    expect(out![400]).toBeCloseTo(fadeGain(0, 10), 6);
    expect(out![390]).toBeCloseTo(fadeGain(9, 10), 6); // first sample of the 10-frame fade-out zone
    expect(out![389]).toBe(1); // just before the zone
    expect(out![409]).toBeCloseTo(fadeGain(9, 10), 6); // last sample of the 10-frame fade-in zone
    expect(out![410]).toBe(1);
    expect(out![399]!).toBeLessThan(0.05);
  });

  it('fades the start when the head was removed and the end when the tail was removed', () => {
    const map = TimeMap.fromRemoved(1000, [
      { start: 0, end: 100 },
      { start: 900, end: 1000 },
    ]);
    const [out] = renderAll([dc(1000)], { timeMap: map, fadeFrames: 8 });
    expect(out![0]!).toBeLessThan(0.1);
    expect(out![out!.length - 1]!).toBeLessThan(0.1);
    expect(out![100]).toBe(1);
  });

  it('shortens fades inside tiny kept ranges so they never overlap', () => {
    const map = TimeMap.fromRemoved(100, [
      { start: 0, end: 40 },
      { start: 46, end: 100 },
    ]);
    const [out] = renderAll([dc(100)], { timeMap: map, fadeFrames: 20 });
    expect(out!.length).toBe(6);
    // 6 frames, fade shortened to 3 on each side
    expect(Array.from(out!).every((v) => v > 0 && v < 1)).toBe(true);
  });

  it('chunked rendering is bit-identical to rendering everything at once', () => {
    const src = new Float32Array(5000).map((_, i) => Math.sin(i * 0.05));
    const map = TimeMap.fromRemoved(5000, [
      { start: 300, end: 900 },
      { start: 1500, end: 1503 },
      { start: 3000, end: 4000 },
    ]);
    const plan = { timeMap: map, fadeFrames: 32 };
    const [all] = renderAll([src], plan);
    const pieces = new Float32Array(map.resultFrames);
    let pos = 0;
    for (const size of [1, 7, 333, 1000, 64, 5000]) {
      if (pos >= map.resultFrames) break;
      const n = Math.min(size, map.resultFrames - pos);
      const chunk = new Float32Array(n);
      renderResult([src], plan, pos, n, [chunk]);
      pieces.set(chunk, pos);
      pos += n;
    }
    for (let i = pos; i < map.resultFrames; i++) {
      const chunk = new Float32Array(1);
      renderResult([src], plan, i, 1, [chunk]);
      pieces[i] = chunk[0]!;
    }
    expect(Array.from(pieces)).toEqual(Array.from(all!));
  });

  it('zero fade copies source samples exactly and zero-fills past the end', () => {
    const src = Float32Array.from({ length: 50 }, (_, i) => i / 100);
    const map = TimeMap.fromRemoved(50, [{ start: 10, end: 20 }]);
    const out = new Float32Array(50);
    const real = renderResult([src], { timeMap: map, fadeFrames: 0 }, 0, 50, [out]);
    expect(real).toBe(40);
    expect(out[9]).toBeCloseTo(0.09, 6);
    expect(out[10]).toBeCloseTo(0.2, 6);
    expect(out[40]).toBe(0);
  });

  it('renders every channel with the same junctions (multichannel shares time cuts)', () => {
    const a = dc(200);
    const b = new Float32Array(200).fill(0.5);
    const map = TimeMap.fromRemoved(200, [{ start: 80, end: 120 }]);
    const [l, r] = renderAll([a, b], { timeMap: map, fadeFrames: 6 });
    for (let i = 0; i < l!.length; i++) expect(r![i]).toBeCloseTo(l![i]! * 0.5, 6);
  });
});

describe('EDL export', () => {
  it('JSON is self-describing, uses half-open frames and omits the file name by default', () => {
    const s = withAuto([cut(100, 300)]);
    const edl = buildEdl(s, configFromPreset('natural-podcast'));
    const json = JSON.parse(edlToJson(edl));
    expect(json.timebase.ranges).toContain('half-open');
    expect(json.removeRanges[0]).toMatchObject({ startFrame: 100, endFrame: 300, durationSeconds: 0.2 });
    expect(json.result).toMatchObject({ frames: 800, removedFrames: 200, cutCount: 1 });
    expect(json.algorithmVersion).toBe('sr-1.0.0');
    expect(json.config.thresholdDbfs).toBe(-40);
    expect(json.sourceFileName).toBeUndefined();
    expect(JSON.parse(edlToJson(edl, { includeFileName: 'a.wav' })).sourceFileName).toBe('a.wav');
  });

  it('CSV has one numeric row per removed range', () => {
    const s = withAuto([cut(100, 300), cut(600, 700)]);
    const csv = edlToCsv(buildEdl(s, configFromPreset('natural-podcast')))
      .trim()
      .split('\n');
    expect(csv[0]).toBe('index,start_frame,end_frame,start_seconds,end_seconds,duration_seconds,sample_rate');
    expect(csv[1]).toBe('1,100,300,0.1,0.3,0.2,1000');
    expect(csv).toHaveLength(3);
  });
});
