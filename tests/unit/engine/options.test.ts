import { describe, expect, it } from 'vitest';
import { LIMITS } from '@/core/audio';
import { EngineError } from '@/engine/errors';
import { MODES, OPERATIONS, PRESET_IDS, resolveDetection } from '@/engine/options';

const failure = (run: () => unknown): EngineError => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    return error as EngineError;
  }
  throw new Error('expected the call to throw');
};

describe('resolveDetection', () => {
  it('defaults to the natural-podcast preset, exactly as the web app does', () => {
    const resolved = resolveDetection();
    expect(resolved.basePreset).toBe('natural-podcast');
    expect(resolved.preset).toBe('natural-podcast');
    expect(resolved.config).toMatchObject({ mode: 'threshold', operation: 'shorten', thresholdDbfs: -40, minSilenceMs: 700, retainedPauseMs: 300, paddingMs: 80, fadeMs: 5 });
    expect(resolved.notes).toEqual([]);
  });

  it.each([
    ['tight-narration', { thresholdDbfs: -35, minSilenceMs: 350, retainedPauseMs: 160, paddingMs: 40, fadeMs: 5 }],
    ['gentle-interview', { thresholdDbfs: -45, minSilenceMs: 1000, retainedPauseMs: 450, paddingMs: 120, fadeMs: 5 }],
  ] as const)('starts from the %s preset', (preset, expected) => {
    const resolved = resolveDetection({ preset });
    expect(resolved.preset).toBe(preset);
    expect(resolved.config).toMatchObject(expected);
  });

  it('keeps the base preset but reports "custom" once any setting differs', () => {
    const resolved = resolveDetection({ preset: 'tight-narration', thresholdDbfs: -50 });
    expect(resolved.basePreset).toBe('tight-narration');
    expect(resolved.preset).toBeNull();
    expect(resolved.config.thresholdDbfs).toBe(-50);
    expect(resolved.config.minSilenceMs).toBe(350);
  });

  it('still recognises the preset when an override equals the preset value', () => {
    expect(resolveDetection({ thresholdDbfs: -40, minSilenceMs: 700 }).preset).toBe('natural-podcast');
  });

  it('accepts every limit exactly at its bounds', () => {
    for (const key of ['thresholdDbfs', 'minSilenceMs', 'retainedPauseMs', 'paddingMs', 'fadeMs', 'vadSensitivity'] as const) {
      expect(() => resolveDetection({ [key]: LIMITS[key].min })).not.toThrow();
      expect(() => resolveDetection({ [key]: LIMITS[key].max })).not.toThrow();
    }
  });

  it.each([
    ['thresholdDbfs', -70.5, 'between -70 and -15 dBFS (got -70.5)'],
    ['thresholdDbfs', -10, 'between -70 and -15 dBFS (got -10)'],
    ['minSilenceMs', 50, 'between 100 and 5000 ms (got 50)'],
    ['retainedPauseMs', 1001, 'between 0 and 1000 ms (got 1001)'],
    ['paddingMs', 301, 'between 0 and 300 ms (got 301)'],
    ['fadeMs', -1, 'between 0 and 20 ms (got -1)'],
    ['vadSensitivity', 1.01, 'between 0 and 1 (got 1.01)'],
  ] as const)('rejects %s = %s and says what is allowed (never clamps silently)', (key, value, text) => {
    const error = failure(() => resolveDetection({ [key]: value }));
    expect(error.code).toBe('invalid-argument');
    expect(error.message).toContain(text);
    expect(error.message).toContain(key);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, '-40' as unknown as number])('rejects the non-number %j', (value) => {
    expect(failure(() => resolveDetection({ thresholdDbfs: value })).message).toBe('thresholdDbfs must be a number.');
  });

  it('lists the valid choices when a name is wrong', () => {
    expect(failure(() => resolveDetection({ mode: 'loud' as never })).message).toContain(MODES.join(', '));
    expect(failure(() => resolveDetection({ operation: 'delete' as never })).message).toContain(OPERATIONS.join(', '));
    expect(failure(() => resolveDetection({ preset: 'fast' as never })).message).toContain(PRESET_IDS.join(', '));
    expect(failure(() => resolveDetection({ trimHead: 'yes' as never })).message).toBe('trimHead must be true or false.');
  });

  it('explains settings that interact instead of silently changing the outcome', () => {
    const raised = resolveDetection({ retainedPauseMs: 50, paddingMs: 100 });
    expect(raised.effectiveRetainedPauseMs).toBe(200);
    expect(raised.notes).toEqual(['retainedPauseMs 50 is below twice paddingMs (100), so 200 ms are kept in every shortened pause.']);

    const short = resolveDetection({ minSilenceMs: 300, retainedPauseMs: 400 });
    expect(short.notes[0]).toMatch(/minSilenceMs 300 is not longer than the 400 ms kept in every pause/);

    const trim = resolveDetection({ operation: 'trim-ends', retainedPauseMs: 123 });
    expect(trim.notes[0]).toMatch(/has no effect with the operation "trim-ends"/);
  });

  it('exposes the vad mode and its sensitivity', () => {
    const resolved = resolveDetection({ mode: 'vad', vadSensitivity: 0.8 });
    expect(resolved.config).toMatchObject({ mode: 'vad', vadSensitivity: 0.8 });
  });

  it('names a preset by its timing values only; mode, operation and trims are separate settings (as in the web app)', () => {
    expect(resolveDetection({ mode: 'vad', operation: 'remove', trimHead: false }).preset).toBe('natural-podcast');
    expect(resolveDetection({ mode: 'vad', paddingMs: 81 }).preset).toBeNull();
  });
});
