import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONFIG,
  LIMITS,
  PRESETS,
  complementRanges,
  configFromPreset,
  containsFrame,
  intersectRanges,
  matchingPreset,
  normalizeRanges,
  subtractRanges,
  totalLength,
  unionRanges,
  validateConfig,
} from '@/core/audio';

describe('range algebra', () => {
  it('normalizes: clips, drops empty, sorts, merges overlapping and touching ranges', () => {
    const r = normalizeRanges(
      [
        { start: 50, end: 60 },
        { start: -10, end: 5 },
        { start: 4, end: 10 },
        { start: 10, end: 12 },
        { start: 30, end: 30 },
        { start: 200, end: 300 },
      ],
      0,
      100,
    );
    expect(r).toEqual([
      { start: 0, end: 12 },
      { start: 50, end: 60 },
    ]);
  });

  it('rounds non-integer boundaries to whole frames, drops NaN and clamps Infinity to the limit', () => {
    expect(normalizeRanges([{ start: 10.4, end: 20.6 }])).toEqual([{ start: 10, end: 21 }]);
    expect(normalizeRanges([{ start: Number.NaN, end: 5 }])).toEqual([]);
    expect(normalizeRanges([{ start: 0, end: Number.POSITIVE_INFINITY }], 0, 100)).toEqual([{ start: 0, end: 100 }]);
  });

  it('subtracts, intersects and complements correctly', () => {
    const a = [{ start: 0, end: 100 }];
    const b = [
      { start: 10, end: 20 },
      { start: 50, end: 60 },
      { start: 90, end: 120 },
    ];
    expect(subtractRanges(a, b)).toEqual([
      { start: 0, end: 10 },
      { start: 20, end: 50 },
      { start: 60, end: 90 },
    ]);
    expect(intersectRanges(a, b)).toEqual([
      { start: 10, end: 20 },
      { start: 50, end: 60 },
      { start: 90, end: 100 },
    ]);
    expect(complementRanges(b, 100)).toEqual([
      { start: 0, end: 10 },
      { start: 20, end: 50 },
      { start: 60, end: 90 },
    ]);
    expect(totalLength(complementRanges(b, 100)) + totalLength(intersectRanges(a, b))).toBe(100);
  });

  it('subtract keeps everything when nothing overlaps and returns [] when fully covered', () => {
    expect(subtractRanges([{ start: 5, end: 9 }], [{ start: 20, end: 30 }])).toEqual([{ start: 5, end: 9 }]);
    expect(subtractRanges([{ start: 5, end: 9 }], [{ start: 0, end: 100 }])).toEqual([]);
  });

  it('union and containsFrame use half-open semantics', () => {
    const u = unionRanges([{ start: 0, end: 10 }], [{ start: 10, end: 20 }]);
    expect(u).toEqual([{ start: 0, end: 20 }]);
    expect(containsFrame([{ start: 5, end: 10 }], 5)).toBe(true);
    expect(containsFrame([{ start: 5, end: 10 }], 10)).toBe(false);
  });
});

describe('presets and validation', () => {
  it('matches the PRD preset table', () => {
    const byId = Object.fromEntries(PRESETS.map((p) => [p.id, p.config]));
    expect(byId['natural-podcast']).toMatchObject({ thresholdDbfs: -40, minSilenceMs: 700, retainedPauseMs: 300 });
    expect(byId['tight-narration']).toMatchObject({ thresholdDbfs: -35, minSilenceMs: 350, retainedPauseMs: 160 });
    expect(byId['gentle-interview']).toMatchObject({ thresholdDbfs: -45, minSilenceMs: 1000, retainedPauseMs: 450 });
  });

  it('every preset sits inside the documented limits', () => {
    for (const p of PRESETS) {
      expect(p.config.thresholdDbfs).toBeGreaterThanOrEqual(LIMITS.thresholdDbfs.min);
      expect(p.config.thresholdDbfs).toBeLessThanOrEqual(LIMITS.thresholdDbfs.max);
      expect(p.config.paddingMs).toBeLessThanOrEqual(LIMITS.paddingMs.max);
      expect(p.config.fadeMs).toBeLessThanOrEqual(LIMITS.fadeMs.max);
    }
  });

  it('clamps out-of-range values and reports them', () => {
    const { config, issues } = validateConfig({ thresholdDbfs: -200, minSilenceMs: 10, retainedPauseMs: 5000, paddingMs: 900, fadeMs: 99 });
    expect(config.thresholdDbfs).toBe(-70);
    expect(config.minSilenceMs).toBe(100);
    expect(config.retainedPauseMs).toBe(1000);
    expect(config.paddingMs).toBe(300);
    expect(config.fadeMs).toBe(20);
    expect(issues.filter((i) => i.code === 'clamped').length).toBe(5);
  });

  it('never throws on garbage and falls back to defaults with an issue', () => {
    const { config, issues } = validateConfig({ thresholdDbfs: Number.NaN, minSilenceMs: 'x' as unknown as number, mode: 'bogus' as never, operation: 'zap' as never });
    expect(config.thresholdDbfs).toBe(DEFAULT_CONFIG.thresholdDbfs);
    expect(config.minSilenceMs).toBe(DEFAULT_CONFIG.minSilenceMs);
    expect(config.mode).toBe('threshold');
    expect(config.operation).toBe('shorten');
    expect(issues.map((i) => i.code)).toEqual(expect.arrayContaining(['invalid-number', 'unknown-mode', 'unknown-operation']));
  });

  it('explains the padding vs retained pause conflict and applies the protective value', () => {
    const v = validateConfig({ paddingMs: 200, retainedPauseMs: 100 });
    expect(v.effectiveRetainedPauseMs).toBe(400);
    expect(v.issues.some((i) => i.code === 'retained-raised-to-padding')).toBe(true);
  });

  it('detects which preset a config still equals', () => {
    expect(matchingPreset(configFromPreset('tight-narration'))).toBe('tight-narration');
    expect(matchingPreset({ ...configFromPreset('tight-narration'), thresholdDbfs: -36 })).toBeNull();
  });
});
