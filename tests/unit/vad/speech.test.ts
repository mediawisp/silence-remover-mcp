import { describe, expect, it } from 'vitest';
import { speechSilenceIntervals, speechThresholds, speechWindowRanges, summarizeSpeech } from '@/core/vad';

describe('speech decisions', () => {
  it('maps sensitivity to thresholds, with the default at Silero recommended 0.5 / 0.35', () => {
    expect(speechThresholds(0.6).enter).toBeCloseTo(0.5, 10);
    expect(speechThresholds(0.6).exit).toBeCloseTo(0.35, 10);
    expect(speechThresholds(1).enter).toBeLessThan(speechThresholds(0).enter);
    expect(speechThresholds(0).exit).toBeGreaterThan(0);
    expect(speechThresholds(Number.NaN).enter).toBeCloseTo(0.5, 10);
    expect(speechThresholds(5).enter).toBeCloseTo(0.3, 10);
  });

  it('uses hysteresis: one dip between the two thresholds does not end speech', () => {
    //                   enter 0.5 / exit 0.35
    const p = [0.1, 0.9, 0.9, 0.4, 0.9, 0.9, 0.1, 0.1, 0.1, 0.9];
    expect(speechWindowRanges(p, 0.6)).toEqual([{ start: 1, end: 6 }]);
  });

  it('drops blips shorter than two windows and joins speech that is closer than three windows', () => {
    expect(speechWindowRanges([0, 0.9, 0, 0, 0, 0, 0], 0.6)).toEqual([]);
    expect(speechWindowRanges([0.9, 0.9, 0, 0, 0.9, 0.9], 0.6)).toEqual([{ start: 0, end: 6 }]);
    expect(speechWindowRanges([0.9, 0.9, 0, 0, 0, 0.9, 0.9], 0.6)).toEqual([
      { start: 0, end: 2 },
      { start: 5, end: 7 },
    ]);
  });

  it('turns window ranges into source-frame silences at any sample rate', () => {
    // 32 ms windows: window 10 starts at 0.32 s.
    const p = [...new Array(10).fill(0), ...new Array(5).fill(0.95), ...new Array(10).fill(0)];
    for (const rate of [16000, 44100, 48000]) {
      const frames = Math.round(25 * 0.032 * rate);
      const silences = speechSilenceIntervals(p, frames, rate, 0.6);
      expect(silences).toHaveLength(2);
      expect(silences[0]).toEqual({ startFrame: 0, endFrame: Math.round(0.32 * rate) });
      expect(silences[1]!.startFrame).toBe(Math.round(0.48 * rate));
      expect(silences[1]!.endFrame).toBe(frames);
    }
  });

  it('reports a file with no speech as one silence', () => {
    expect(speechSilenceIntervals(new Float32Array(10), 5120, 16000, 0.6)).toEqual([{ startFrame: 0, endFrame: 5120 }]);
    expect(summarizeSpeech(new Float32Array(10), 0.6)).toEqual({ windows: 10, speechShare: 0 });
    expect(summarizeSpeech([], 0.6).speechShare).toBe(0);
  });

  it('higher sensitivity never keeps less speech', () => {
    const p = Array.from({ length: 200 }, (_, i) => 0.5 + 0.45 * Math.sin(i / 7));
    let previous = -1;
    for (const sensitivity of [0, 0.2, 0.4, 0.6, 0.8, 1]) {
      const share = summarizeSpeech(p, sensitivity).speechShare;
      expect(share).toBeGreaterThanOrEqual(previous);
      previous = share;
    }
  });
});
