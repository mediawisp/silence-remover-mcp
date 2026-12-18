import { describe, expect, it } from 'vitest';
import { DEFAULT_PRESET_ID, LIMITS, PRESETS, configFromPreset } from '@/core/audio';
import { MODES, OPERATIONS, PRESET_IDS, resolveDetection } from '@/engine/options';
import { describePresets } from '@/engine/presets';

describe('describePresets', () => {
  const info = describePresets();

  it('lists exactly the presets of the audio core, with their values, so the two cannot drift apart', () => {
    expect(info.presets.map((preset) => preset.id)).toEqual(PRESET_IDS);
    for (const [index, preset] of PRESETS.entries()) {
      const listed = info.presets[index]!;
      expect(listed).toMatchObject({
        id: preset.id,
        thresholdDbfs: preset.config.thresholdDbfs,
        minSilenceMs: preset.config.minSilenceMs,
        retainedPauseMs: preset.config.retainedPauseMs,
        paddingMs: preset.config.paddingMs,
        fadeMs: preset.config.fadeMs,
      });
      expect(listed.name.length).toBeGreaterThan(3);
      expect(listed.description.length).toBeGreaterThan(20);
    }
  });

  it('reports the real limits and defaults', () => {
    for (const key of ['thresholdDbfs', 'minSilenceMs', 'retainedPauseMs', 'paddingMs', 'fadeMs', 'vadSensitivity'] as const) {
      expect(info.limits[key]).toMatchObject({ min: LIMITS[key].min, max: LIMITS[key].max });
      expect(info.limits[key].unit.length).toBeGreaterThan(0);
    }
    const defaults = resolveDetection().config;
    expect(info.defaults).toEqual({
      preset: DEFAULT_PRESET_ID,
      mode: defaults.mode,
      operation: defaults.operation,
      trimHead: defaults.trimHead,
      trimTail: defaults.trimTail,
      vadSensitivity: defaults.vadSensitivity,
    });
    expect(configFromPreset(DEFAULT_PRESET_ID).vadSensitivity).toBe(info.defaults.vadSensitivity);
  });

  it('explains every mode and operation once, and says when to use and avoid each mode', () => {
    expect(info.modes.map((mode) => mode.id)).toEqual(MODES);
    expect(info.operations.map((operation) => operation.id)).toEqual(OPERATIONS);
    for (const mode of info.modes) {
      for (const text of [mode.name, mode.how, mode.useWhen, mode.avoidWhen, mode.speed]) expect(text.length).toBeGreaterThan(3);
    }
  });

  it('states the review rule with the real threshold, and what the tool is not for', () => {
    expect(info.review.rule).toContain('more than 40%');
    expect(info.review.whatToDo).toContain('https://mediawisp.com/');
    expect(info.notThisTool).toHaveLength(3);
    expect(info.notThisTool.join(' ')).toMatch(/noise reduction/i);
  });

  it('only quotes speeds that were measured (no "100x"), and survives JSON', () => {
    expect(JSON.stringify(info)).not.toMatch(/100x/);
    expect(JSON.parse(JSON.stringify(info))).toEqual(info);
  });
});
