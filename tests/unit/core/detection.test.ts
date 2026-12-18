import { describe, expect, it } from 'vitest';
import {
  DB_FLOOR,
  HYSTERESIS_DB,
  analyzeSource,
  computeWindowDb,
  configFromPreset,
  detectAll,
  detectFromWindowDb,
  detectSilenceIntervals,
  estimateNoiseFloor,
  msToFrames,
  windowCount,
  windowFrames,
} from '@/core/audio';
import { buildMono, dbToAmp, stereoFrom } from '../../helpers/signals';

const SR = 8000;
const natural = configFromPreset('natural-podcast');

describe('window levels', () => {
  it('uses ~20 ms windows and a defined floor for digital silence', () => {
    expect(windowFrames(8000)).toBe(160);
    expect(windowFrames(44100)).toBe(882);
    const clip = buildMono(SR, [{ kind: 'silence', seconds: 1 }]);
    expect(Array.from(analyzeSource(clip)).every((v) => v === DB_FLOOR)).toBe(true);
  });

  it('handles a partial last window', () => {
    const clip = { sampleRate: SR, channels: [new Float32Array(160 * 3 + 10).fill(0.5)], frames: 160 * 3 + 10 };
    expect(windowCount(clip.frames, SR)).toBe(4);
    const db = analyzeSource(clip);
    expect(db[3]).toBeCloseTo(20 * Math.log10(0.5), 6);
  });

  it('treats NaN and Infinity as silence instead of poisoning the level', () => {
    const data = new Float32Array(160).fill(0.25);
    data[3] = Number.NaN;
    data[9] = Number.POSITIVE_INFINITY;
    const out = new Float32Array(1);
    computeWindowDb([data], 160, SR, 0, 1, out);
    expect(Number.isFinite(out[0])).toBe(true);
    expect(out[0]).toBeGreaterThan(-20);
  });

  it('keeps the loudest channel: anti-phase and one-sided material are not silence', () => {
    const tone = buildMono(SR, [{ kind: 'tone', seconds: 1, amp: 0.3 }]).channels[0]!;
    const inverted = tone.map((v) => -v);
    const antiPhase = analyzeSource(stereoFrom(tone, inverted, SR));
    const reference = analyzeSource({ sampleRate: SR, channels: [tone], frames: tone.length });
    expect(antiPhase[10]).toBeCloseTo(reference[10]!, 5);
    expect(antiPhase[10]).toBeGreaterThan(-20);

    const oneSided = analyzeSource(stereoFrom(new Float32Array(tone.length), tone, SR));
    expect(oneSided[10]).toBeCloseTo(reference[10]!, 5);
  });
});

describe('hysteresis silence detection', () => {
  const opts = { sampleRate: SR, frames: 160 * 20, thresholdDb: -40, minSilenceFrames: 0 };

  it('enters below the threshold but only leaves at threshold + 3 dB', () => {
    const quiet = -50;
    const bump = -40 + HYSTERESIS_DB - 0.5; // inside the hysteresis band
    const loud = -40 + HYSTERESIS_DB + 0.5; // clearly above the exit threshold
    const db = [quiet, quiet, bump, quiet, quiet, loud, quiet, quiet];
    const found = detectSilenceIntervals(db, { ...opts, frames: 160 * db.length });
    expect(found).toEqual([
      { startFrame: 0, endFrame: 160 * 5 },
      { startFrame: 160 * 6, endFrame: 160 * 8 },
    ]);
  });

  it('a window exactly at the threshold counts as sound (strictly below is silence)', () => {
    const found = detectSilenceIntervals([-40, -40, -40], { ...opts, frames: 480 });
    expect(found).toEqual([]);
  });

  it('applies the minimum silence length inclusively', () => {
    const min = msToFrames(700, SR); // 5600 frames = 35 windows
    const exactly = new Array<number>(35).fill(-80).concat([0]);
    const tooShort = new Array<number>(34).fill(-80).concat([0]);
    expect(detectSilenceIntervals(exactly, { ...opts, frames: 160 * 36, minSilenceFrames: min })).toHaveLength(1);
    expect(detectSilenceIntervals(tooShort, { ...opts, frames: 160 * 35, minSilenceFrames: min })).toHaveLength(0);
  });
});

describe('planning cuts from a clip with head, internal and tail silence', () => {
  const clip = buildMono(SR, [
    { kind: 'silence', seconds: 1 },
    { kind: 'tone', seconds: 2 },
    { kind: 'silence', seconds: 1.5 },
    { kind: 'tone', seconds: 2 },
    { kind: 'silence', seconds: 1 },
  ]);

  it('shortens the internal pause, trims head and tail but keeps the padding', () => {
    const out = detectAll(clip, natural);
    const pad = msToFrames(80, SR);
    expect(out.cuts.map((c) => [c.kind, c.startFrame, c.endFrame])).toEqual([
      ['head', 0, 1 * SR - pad],
      ['silence', 3 * SR + msToFrames(150, SR), 4.5 * SR - msToFrames(150, SR)],
      ['tail', 6.5 * SR + pad, clip.frames],
    ]);
    // the padding next to the speech survives on both sides of every cut
    const first = out.cuts[0]!;
    expect(1 * SR - first.endFrame).toBe(pad);
  });

  it('remove mode keeps only the padding inside the pause', () => {
    const out = detectAll(clip, { ...natural, operation: 'remove' });
    const internal = out.cuts.find((c) => c.kind === 'silence')!;
    const pad = msToFrames(80, SR);
    expect(internal.startFrame).toBe(3 * SR + pad);
    expect(internal.endFrame).toBe(4.5 * SR - pad);
  });

  it('trim-ends mode only touches head and tail', () => {
    const out = detectAll(clip, { ...natural, operation: 'trim-ends' });
    expect(out.cuts.map((c) => c.kind)).toEqual(['head', 'tail']);
  });

  it('head and tail are controlled independently', () => {
    expect(detectAll(clip, { ...natural, trimHead: false }).cuts.map((c) => c.kind)).toEqual(['silence', 'tail']);
    expect(detectAll(clip, { ...natural, trimTail: false }).cuts.map((c) => c.kind)).toEqual(['head', 'silence']);
  });

  it('never removes more than exists: retained pause larger than the silence leaves it alone', () => {
    const out = detectAll(clip, { ...natural, retainedPauseMs: 1000, minSilenceMs: 700, operation: 'shorten' });
    // 1.5 s silence, keep 1.0 s -> remove 0.5 s in the middle
    const internal = out.cuts.find((c) => c.kind === 'silence')!;
    expect(internal.endFrame - internal.startFrame).toBe(0.5 * SR);
    const noRoom = detectAll(clip, { ...natural, retainedPauseMs: 1000, paddingMs: 300, minSilenceMs: 700 });
    // padding 300 -> keep >= 600 ms; still room (900 ms) -> cut exists
    expect(noRoom.cuts.some((c) => c.kind === 'silence')).toBe(true);
    const tight = buildMono(SR, [
      { kind: 'tone', seconds: 1 },
      { kind: 'silence', seconds: 0.8 },
      { kind: 'tone', seconds: 1 },
    ]);
    const none = detectAll(tight, { ...natural, retainedPauseMs: 900, minSilenceMs: 700 });
    expect(none.cuts).toEqual([]);
  });

  it('ignores pauses shorter than the minimum silence', () => {
    const short = buildMono(SR, [
      { kind: 'tone', seconds: 1 },
      { kind: 'silence', seconds: 0.5 },
      { kind: 'tone', seconds: 1 },
    ]);
    expect(detectAll(short, natural).cuts).toEqual([]);
  });

  it('proposes nothing for a recording without pauses', () => {
    const talk = buildMono(SR, [{ kind: 'tone', seconds: 5 }]);
    const out = detectAll(talk, natural);
    expect(out.cuts).toEqual([]);
    expect(out.allSilent).toBe(false);
  });

  it('flags an entirely silent recording and proposes no cut (never an empty file)', () => {
    const quiet = buildMono(SR, [{ kind: 'silence', seconds: 4 }]);
    const out = detectAll(quiet, natural);
    expect(out.allSilent).toBe(true);
    expect(out.cuts).toEqual([]);
  });

  it('treats consecutive silences separated by one loud window as separate cuts', () => {
    const c = buildMono(SR, [
      { kind: 'tone', seconds: 1 },
      { kind: 'silence', seconds: 1 },
      { kind: 'tone', seconds: 0.02 },
      { kind: 'silence', seconds: 1 },
      { kind: 'tone', seconds: 1 },
    ]);
    expect(detectAll(c, natural).cuts.filter((x) => x.kind === 'silence')).toHaveLength(2);
  });

  it('handles non-whole-window boundaries without off-by-one growth of the cut', () => {
    // 0.9 s of tone then silence: boundary at 7200 frames = 45 windows, still aligned; use an odd boundary instead
    const odd = buildMono(SR, [
      { kind: 'tone', seconds: 1.0103 },
      { kind: 'silence', seconds: 1.5 },
      { kind: 'tone', seconds: 1 },
    ]);
    const out = detectAll(odd, natural);
    const cut = out.cuts.find((x) => x.kind === 'silence')!;
    const toneEnd = Math.round(1.0103 * SR);
    expect(cut.startFrame).toBeGreaterThanOrEqual(toneEnd); // never eats into the sound
    expect(cut.endFrame).toBeLessThanOrEqual(toneEnd + 1.5 * SR);
    expect(Number.isInteger(cut.startFrame) && Number.isInteger(cut.endFrame)).toBe(true);
  });
});

describe('re-detection from stored window levels', () => {
  it('produces identical output to a full run, without touching PCM', () => {
    const clip = buildMono(SR, [
      { kind: 'tone', seconds: 1 },
      { kind: 'silence', seconds: 2 },
      { kind: 'tone', seconds: 1 },
    ]);
    const db = analyzeSource(clip);
    const a = detectFromWindowDb(db, clip.frames, SR, natural);
    const b = detectAll(clip, natural);
    expect(a.cuts).toEqual(b.cuts);
    const other = detectFromWindowDb(db, clip.frames, SR, { ...natural, minSilenceMs: 3000 });
    expect(other.cuts).toEqual([]);
  });
});

describe('automatic noise floor', () => {
  const speechLike = (floorDb: number, seed = 1) =>
    buildMono(SR, [
      { kind: 'noise', seconds: 2, amp: dbToAmp(floorDb), seed },
      { kind: 'tone', seconds: 3, amp: 0.2 },
      { kind: 'noise', seconds: 2, amp: dbToAmp(floorDb), seed: seed + 1 },
      { kind: 'tone', seconds: 3, amp: 0.2 },
      { kind: 'noise', seconds: 2, amp: dbToAmp(floorDb), seed: seed + 2 },
    ]);

  it('places the threshold just above a quiet noise floor', () => {
    const est = estimateNoiseFloor(analyzeSource(speechLike(-60)), SR);
    expect(est.lowConfidence).toBe(false);
    expect(est.thresholdDb).toBeGreaterThan(-60);
    expect(est.thresholdDb).toBeLessThan(-48);
  });

  it('follows a louder noise floor and the resulting cuts still land inside the noisy gaps', () => {
    const clip = speechLike(-45);
    const out = detectAll(clip, { ...natural, mode: 'auto-noise-floor' });
    expect(out.thresholdDbUsed).toBeGreaterThan(-45);
    // clip layout: noise 2s | tone 3s | noise 2s | tone 3s | noise 2s -> head, one internal gap, tail
    expect(out.cuts.map((c) => c.kind)).toEqual(['head', 'silence', 'tail']);
    for (const cut of out.cuts) {
      // no cut may overlap the 3 s tone blocks
      const toneBlocks: [number, number][] = [
        [2 * SR, 5 * SR],
        [7 * SR, 10 * SR],
      ];
      for (const [a, b] of toneBlocks) expect(cut.endFrame <= a || cut.startFrame >= b).toBe(true);
    }
  });

  it('is conservative for continuous material with low contrast (e.g. music or non-stop speech)', () => {
    const steady = buildMono(SR, [{ kind: 'noise', seconds: 8, amp: dbToAmp(-25) }]);
    const est = estimateNoiseFloor(analyzeSource(steady), SR);
    expect(est.lowConfidence).toBe(true);
    expect(est.reason).toBe('low-contrast');
    const out = detectAll(steady, { ...natural, mode: 'auto-noise-floor' });
    expect(out.cuts).toEqual([]);
  });

  it('reports no-signal for digital silence', () => {
    const est = estimateNoiseFloor(analyzeSource(buildMono(SR, [{ kind: 'silence', seconds: 3 }])), SR);
    expect(est.reason).toBe('no-signal');
    expect(est.lowConfidence).toBe(true);
  });
});
