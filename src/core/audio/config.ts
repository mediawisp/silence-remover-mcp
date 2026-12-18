import { ALGORITHM_VERSION, type DetectionConfig, type DetectionMode, type CutOperation } from './types';

export const LIMITS = {
  thresholdDbfs: { min: -70, max: -15 },
  minSilenceMs: { min: 100, max: 5000 },
  retainedPauseMs: { min: 0, max: 1000 },
  paddingMs: { min: 0, max: 300 },
  fadeMs: { min: 0, max: 20 },
  vadSensitivity: { min: 0, max: 1 },
} as const;

export type PresetId = 'natural-podcast' | 'tight-narration' | 'gentle-interview';

export interface Preset {
  id: PresetId;
  config: Pick<DetectionConfig, 'thresholdDbfs' | 'minSilenceMs' | 'retainedPauseMs' | 'paddingMs' | 'fadeMs'>;
}

/**
 * Preset threshold / minimum silence / retained pause come from the PRD table. Padding and fade values
 * are our own starting points, not an industry standard: the evaluation in docs/reports/algorithm.md shows they
 * do not clip speech in synthetic recordings, but they have not been tuned on recordings of real people.
 */
export const PRESETS: readonly Preset[] = [
  { id: 'natural-podcast', config: { thresholdDbfs: -40, minSilenceMs: 700, retainedPauseMs: 300, paddingMs: 80, fadeMs: 5 } },
  { id: 'tight-narration', config: { thresholdDbfs: -35, minSilenceMs: 350, retainedPauseMs: 160, paddingMs: 40, fadeMs: 5 } },
  { id: 'gentle-interview', config: { thresholdDbfs: -45, minSilenceMs: 1000, retainedPauseMs: 450, paddingMs: 120, fadeMs: 5 } },
];

export const DEFAULT_PRESET_ID: PresetId = 'natural-podcast';

export function getPreset(id: PresetId): Preset {
  const preset = PRESETS.find((p) => p.id === id);
  if (!preset) throw new Error(`Unknown preset: ${id}`);
  return preset;
}

export function configFromPreset(id: PresetId, overrides: Partial<DetectionConfig> = {}): DetectionConfig {
  const base: DetectionConfig = {
    mode: 'threshold',
    operation: 'shorten',
    ...getPreset(id).config,
    trimHead: true,
    trimTail: true,
    vadSensitivity: 0.6,
    algorithmVersion: ALGORITHM_VERSION,
  };
  return { ...base, ...overrides };
}

export const DEFAULT_CONFIG: DetectionConfig = configFromPreset(DEFAULT_PRESET_ID);

export type ConfigIssueCode =
  'invalid-number' | 'clamped' | 'retained-raised-to-padding' | 'min-silence-below-retained' | 'unknown-mode' | 'unknown-operation' | 'trim-ends-ignores-retained';

export interface ConfigIssue {
  code: ConfigIssueCode;
  field: keyof DetectionConfig;
  /** Value the caller supplied. */
  from?: number | string;
  /** Value actually used. */
  to?: number | string;
  severity: 'info' | 'warning';
}

export interface ValidatedConfig {
  config: DetectionConfig;
  issues: ConfigIssue[];
  /** Retained pause really applied once padding is respected: max(retained, 2 x padding). */
  effectiveRetainedPauseMs: number;
}

const MODES: readonly DetectionMode[] = ['threshold', 'auto-noise-floor', 'vad'];
const OPERATIONS: readonly CutOperation[] = ['shorten', 'remove', 'trim-ends'];

function clampNumber(
  key: 'thresholdDbfs' | 'minSilenceMs' | 'retainedPauseMs' | 'paddingMs' | 'fadeMs' | 'vadSensitivity',
  value: unknown,
  fallback: number,
  issues: ConfigIssue[],
): number {
  const { min, max } = LIMITS[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    issues.push({ code: 'invalid-number', field: key, to: fallback, severity: 'warning' });
    return fallback;
  }
  const clamped = Math.min(max, Math.max(min, value));
  if (clamped !== value) issues.push({ code: 'clamped', field: key, from: value, to: clamped, severity: 'warning' });
  return clamped;
}

/**
 * Never throws: invalid values are replaced and explained so a half-typed number cannot crash the
 * editor. Conflicts are described (with `info` severity) because the effective protection always wins.
 */
export function validateConfig(input: Partial<DetectionConfig>, fallback: DetectionConfig = DEFAULT_CONFIG): ValidatedConfig {
  const issues: ConfigIssue[] = [];
  const mode = MODES.includes(input.mode as DetectionMode) ? (input.mode as DetectionMode) : fallback.mode;
  if (input.mode !== undefined && mode !== input.mode) issues.push({ code: 'unknown-mode', field: 'mode', from: String(input.mode), to: mode, severity: 'warning' });
  const operation = OPERATIONS.includes(input.operation as CutOperation) ? (input.operation as CutOperation) : fallback.operation;
  if (input.operation !== undefined && operation !== input.operation) {
    issues.push({ code: 'unknown-operation', field: 'operation', from: String(input.operation), to: operation, severity: 'warning' });
  }

  const config: DetectionConfig = {
    mode,
    operation,
    thresholdDbfs: clampNumber('thresholdDbfs', input.thresholdDbfs ?? fallback.thresholdDbfs, fallback.thresholdDbfs, issues),
    minSilenceMs: Math.round(clampNumber('minSilenceMs', input.minSilenceMs ?? fallback.minSilenceMs, fallback.minSilenceMs, issues)),
    retainedPauseMs: Math.round(clampNumber('retainedPauseMs', input.retainedPauseMs ?? fallback.retainedPauseMs, fallback.retainedPauseMs, issues)),
    paddingMs: Math.round(clampNumber('paddingMs', input.paddingMs ?? fallback.paddingMs, fallback.paddingMs, issues)),
    fadeMs: Math.round(clampNumber('fadeMs', input.fadeMs ?? fallback.fadeMs, fallback.fadeMs, issues) * 10) / 10,
    trimHead: input.trimHead ?? fallback.trimHead,
    trimTail: input.trimTail ?? fallback.trimTail,
    vadSensitivity: clampNumber('vadSensitivity', input.vadSensitivity ?? fallback.vadSensitivity, fallback.vadSensitivity, issues),
    algorithmVersion: ALGORITHM_VERSION,
  };

  const effectiveRetainedPauseMs = Math.max(config.retainedPauseMs, 2 * config.paddingMs);
  if (config.operation === 'shorten' && effectiveRetainedPauseMs > config.retainedPauseMs) {
    issues.push({ code: 'retained-raised-to-padding', field: 'retainedPauseMs', from: config.retainedPauseMs, to: effectiveRetainedPauseMs, severity: 'info' });
  }
  if (config.operation === 'shorten' && config.minSilenceMs <= effectiveRetainedPauseMs) {
    issues.push({ code: 'min-silence-below-retained', field: 'minSilenceMs', from: config.minSilenceMs, to: effectiveRetainedPauseMs, severity: 'info' });
  }
  if (config.operation === 'trim-ends' && config.retainedPauseMs > 0) {
    issues.push({ code: 'trim-ends-ignores-retained', field: 'retainedPauseMs', from: config.retainedPauseMs, severity: 'info' });
  }
  return { config, issues, effectiveRetainedPauseMs };
}

/** Identify which preset a config still matches exactly (for UI highlighting); null when customised. */
export function matchingPreset(config: DetectionConfig): PresetId | null {
  for (const preset of PRESETS) {
    const p = preset.config;
    if (
      config.thresholdDbfs === p.thresholdDbfs &&
      config.minSilenceMs === p.minSilenceMs &&
      config.retainedPauseMs === p.retainedPauseMs &&
      config.paddingMs === p.paddingMs &&
      config.fadeMs === p.fadeMs
    ) {
      return preset.id;
    }
  }
  return null;
}
