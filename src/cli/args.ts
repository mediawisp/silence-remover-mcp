import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { BITRATES, MAX_CUTS_LIMIT, type DetectionOptions, type OutputFormat } from '../engine';

/** A mistake in how the program was called (as opposed to a problem with a file): reported with the usage hint, exit code 2. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

/** The settings flags every command that detects silence shares. */
export const DETECTION_FLAGS = {
  preset: { type: 'string' },
  mode: { type: 'string' },
  operation: { type: 'string' },
  threshold: { type: 'string' },
  'min-silence': { type: 'string' },
  'keep-pause': { type: 'string' },
  padding: { type: 'string' },
  fade: { type: 'string' },
  'no-trim-head': { type: 'boolean' },
  'no-trim-tail': { type: 'boolean' },
  'vad-sensitivity': { type: 'string' },
} as const;

export const COMMON_FLAGS = {
  json: { type: 'boolean' },
  quiet: { type: 'boolean', short: 'q' },
  help: { type: 'boolean', short: 'h' },
  'max-memory-mb': { type: 'string' },
} as const;

/** Flags whose value is a number: a negative one (`--threshold -40`) would otherwise be mistaken for another flag. */
const NUMERIC_FLAGS = new Set(['threshold', 'min-silence', 'keep-pause', 'padding', 'fade', 'vad-sensitivity', 'bitrate', 'max-cuts', 'max-memory-mb']);

/**
 * `util.parseArgs` refuses `--threshold -40` ("ambiguous") although that is exactly how anyone types it. Joins a numeric flag
 * with a following negative number into `--threshold=-40` and leaves everything else alone.
 */
export function joinNegativeNumbers(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = argv[i + 1];
    if (arg.startsWith('--') && NUMERIC_FLAGS.has(arg.slice(2)) && next !== undefined && /^-\.?\d/.test(next)) {
      out.push(`${arg}=${next}`);
      i += 1;
    } else {
      out.push(arg);
    }
    if (arg === '--') {
      out.push(...argv.slice(i + 1));
      break;
    }
  }
  return out;
}

/** Parses the arguments of one command; anything wrong becomes a `UsageError` with a one-line message. */
export function parse<const O extends ParseArgsOptionsConfig>(argv: readonly string[], options: O) {
  try {
    return parseArgs({ args: joinNegativeNumbers(argv), options, allowPositionals: true, strict: true });
  } catch (error) {
    // Node's messages are written for programmers; keep the first line, which says what is wrong.
    const first = (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? 'Invalid arguments.';
    throw new UsageError(first.replace(/^Unknown option '(.+?)'\..*$/, "Unknown option '$1'."));
  }
}

export function toNumber(flag: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(value)) throw new UsageError(`--${flag} must be a number (got "${raw}").`);
  return value;
}

export function toInteger(flag: string, raw: string | undefined, limits?: { min: number; max: number }): number | undefined {
  const value = toNumber(flag, raw);
  if (value === undefined) return undefined;
  if (!Number.isInteger(value)) throw new UsageError(`--${flag} must be a whole number (got "${raw}").`);
  if (limits && (value < limits.min || value > limits.max)) throw new UsageError(`--${flag} must be between ${limits.min} and ${limits.max} (got ${value}).`);
  return value;
}

type DetectionValues = { [K in keyof typeof DETECTION_FLAGS]?: string | boolean };

/** The detection flags as engine options. Values are only converted here; the engine checks them against the allowed ranges. */
export function detectionOptions(values: DetectionValues): DetectionOptions {
  const options: DetectionOptions = {};
  const text = (key: keyof DetectionValues): string | undefined => (typeof values[key] === 'string' ? (values[key] as string) : undefined);
  const preset = text('preset');
  const mode = text('mode');
  const operation = text('operation');
  // Spelling is checked by the engine, which knows the allowed values and says them in its error message.
  if (preset !== undefined) options.preset = preset as DetectionOptions['preset'];
  if (mode !== undefined) options.mode = mode as DetectionOptions['mode'];
  if (operation !== undefined) options.operation = operation as DetectionOptions['operation'];
  const threshold = toNumber('threshold', text('threshold'));
  const minSilence = toNumber('min-silence', text('min-silence'));
  const keepPause = toNumber('keep-pause', text('keep-pause'));
  const padding = toNumber('padding', text('padding'));
  const fade = toNumber('fade', text('fade'));
  const sensitivity = toNumber('vad-sensitivity', text('vad-sensitivity'));
  if (threshold !== undefined) options.thresholdDbfs = threshold;
  if (minSilence !== undefined) options.minSilenceMs = minSilence;
  if (keepPause !== undefined) options.retainedPauseMs = keepPause;
  if (padding !== undefined) options.paddingMs = padding;
  if (fade !== undefined) options.fadeMs = fade;
  if (sensitivity !== undefined) options.vadSensitivity = sensitivity;
  if (values['no-trim-head'] === true) options.trimHead = false;
  if (values['no-trim-tail'] === true) options.trimTail = false;
  return options;
}

export function outputFormat(raw: string | undefined): OutputFormat | undefined {
  if (raw === undefined) return undefined;
  const value = raw.toLowerCase().replace(/^\./, '');
  if (value === 'wav' || value === 'mp3' || value === 'm4a' || value === 'flac') return value;
  throw new UsageError(`--format must be wav, mp3, m4a or flac (got "${raw}").`);
}

export function bitrate(raw: string | undefined): number | undefined {
  const value = toInteger('bitrate', raw);
  if (value !== undefined && !(BITRATES as readonly number[]).includes(value)) throw new UsageError(`--bitrate must be one of ${BITRATES.join(', ')} (got ${value}).`);
  return value;
}

export function maxCuts(raw: string | undefined): number | undefined {
  return toInteger('max-cuts', raw, { min: 0, max: MAX_CUTS_LIMIT });
}

export function maxMemoryBytes(raw: string | undefined): number | undefined {
  const mb = toNumber('max-memory-mb', raw);
  if (mb === undefined) return undefined;
  if (mb < 64) throw new UsageError(`--max-memory-mb must be at least 64 (got ${mb}).`);
  return Math.floor(mb * 1024 * 1024);
}

export function edlFormatOf(raw: string | undefined): 'json' | 'csv' | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'json' || raw === 'csv') return raw;
  throw new UsageError(`--edl-format must be json or csv (got "${raw}").`);
}
