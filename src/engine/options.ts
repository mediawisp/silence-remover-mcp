import {
  DEFAULT_PRESET_ID,
  LIMITS,
  PRESETS,
  configFromPreset,
  matchingPreset,
  validateConfig,
  type ConfigIssue,
  type CutOperation,
  type DetectionConfig,
  type DetectionMode,
  type PresetId,
} from '../core/audio';
import { EngineError } from './errors';

export const MODES: readonly DetectionMode[] = ['threshold', 'auto-noise-floor', 'vad'];
export const OPERATIONS: readonly CutOperation[] = ['shorten', 'remove', 'trim-ends'];
export const PRESET_IDS: readonly PresetId[] = PRESETS.map((preset) => preset.id);

/** Every setting that decides where the cuts go. Anything left out comes from the preset. */
export interface DetectionOptions {
  preset?: PresetId | undefined;
  mode?: DetectionMode | undefined;
  operation?: CutOperation | undefined;
  thresholdDbfs?: number | undefined;
  minSilenceMs?: number | undefined;
  retainedPauseMs?: number | undefined;
  paddingMs?: number | undefined;
  fadeMs?: number | undefined;
  trimHead?: boolean | undefined;
  trimTail?: boolean | undefined;
  vadSensitivity?: number | undefined;
}

export interface ResolvedDetection {
  /** The preset the settings started from. */
  basePreset: PresetId;
  /** The preset the final settings still equal exactly, or `null` once anything was changed. */
  preset: PresetId | null;
  config: DetectionConfig;
  /** What is really kept inside a shortened pause: never less than twice the padding. */
  effectiveRetainedPauseMs: number;
  /** Plain-language remarks about settings that interact (nothing is wrong, but the result may differ from what was typed). */
  notes: string[];
}

const NUMERIC: readonly { key: keyof typeof LIMITS; unit: string }[] = [
  { key: 'thresholdDbfs', unit: 'dBFS' },
  { key: 'minSilenceMs', unit: 'ms' },
  { key: 'retainedPauseMs', unit: 'ms' },
  { key: 'paddingMs', unit: 'ms' },
  { key: 'fadeMs', unit: 'ms' },
  { key: 'vadSensitivity', unit: '' },
];

const invalid = (message: string): EngineError => new EngineError('invalid-argument', message);

function describeIssue(issue: ConfigIssue, config: DetectionConfig): string | null {
  switch (issue.code) {
    case 'retained-raised-to-padding':
      return `retainedPauseMs ${issue.from} is below twice paddingMs (${config.paddingMs}), so ${issue.to} ms are kept in every shortened pause.`;
    case 'min-silence-below-retained':
      return `minSilenceMs ${issue.from} is not longer than the ${issue.to} ms kept in every pause, so pauses up to ${issue.to} ms cannot be shortened.`;
    case 'trim-ends-ignores-retained':
      return 'retainedPauseMs has no effect with the operation "trim-ends", which only trims the start and the end.';
    default:
      return null;
  }
}

/**
 * Checks and completes the settings. Out-of-range values are rejected with the allowed range (an agent can fix a number it is
 * told about; it cannot know a value was silently clamped), then the core's own validation reports how settings interact.
 */
export function resolveDetection(options: DetectionOptions = {}): ResolvedDetection {
  const basePreset = options.preset ?? DEFAULT_PRESET_ID;
  if (!PRESET_IDS.includes(basePreset)) throw invalid(`preset must be one of ${PRESET_IDS.join(', ')} (got "${String(basePreset)}").`);
  if (options.mode !== undefined && !MODES.includes(options.mode)) throw invalid(`mode must be one of ${MODES.join(', ')} (got "${String(options.mode)}").`);
  if (options.operation !== undefined && !OPERATIONS.includes(options.operation))
    throw invalid(`operation must be one of ${OPERATIONS.join(', ')} (got "${String(options.operation)}").`);
  for (const key of ['trimHead', 'trimTail'] as const) {
    if (options[key] !== undefined && typeof options[key] !== 'boolean') throw invalid(`${key} must be true or false.`);
  }

  const overrides: Partial<DetectionConfig> = {};
  for (const { key, unit } of NUMERIC) {
    const value = options[key];
    if (value === undefined) continue;
    const { min, max } = LIMITS[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid(`${key} must be a number.`);
    if (value < min || value > max) throw invalid(`${key} must be between ${min} and ${max}${unit ? ` ${unit}` : ''} (got ${value}).`);
    overrides[key] = value;
  }
  if (options.mode !== undefined) overrides.mode = options.mode;
  if (options.operation !== undefined) overrides.operation = options.operation;
  if (options.trimHead !== undefined) overrides.trimHead = options.trimHead;
  if (options.trimTail !== undefined) overrides.trimTail = options.trimTail;

  const validated = validateConfig(configFromPreset(basePreset, overrides));
  const notes = validated.issues.map((issue) => describeIssue(issue, validated.config)).filter((note): note is string => note !== null);
  return { basePreset, preset: matchingPreset(validated.config), config: validated.config, effectiveRetainedPauseMs: validated.effectiveRetainedPauseMs, notes };
}
