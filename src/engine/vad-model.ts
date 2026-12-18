import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VadModelError, parseSileroWeights, type SileroWeights } from '../core/vad';
import { EngineError } from './errors';

/**
 * SHA-256 of `assets/silero-vad-16k.bin`: the Silero VAD v6 (16 kHz) weights, extracted from the official ONNX file by
 * `scripts/vad/extract_silero.py`. The file is checked against this on every load, so a damaged or swapped model is refused
 * instead of silently producing different cuts. (A test keeps this constant equal to the one in `src/core/UPSTREAM.json`.)
 */
export const SILERO_MODEL_SHA256 = 'f20faf850b1f5820aab2d47839fd80c7009db496702390156b86743ec80206bb';

/** Finds `assets/` from wherever this code runs: `src/engine` when tested, `dist` when installed from npm. */
export function modelPath(start: string = dirname(fileURLToPath(import.meta.url))): string {
  let folder = start;
  for (let depth = 0; depth < 5; depth += 1) {
    const candidate = join(folder, 'assets', 'silero-vad-16k.bin');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(folder);
    if (parent === folder) break;
    folder = parent;
  }
  throw new EngineError('vad-model-invalid', 'The bundled voice model (assets/silero-vad-16k.bin) is missing from this installation.', {
    hint: 'Reinstall the package. The "threshold" and "auto-noise-floor" modes work without it.',
  });
}

let cached: { path: string; weights: SileroWeights } | null = null;

export function loadSileroWeights(path: string = modelPath()): SileroWeights {
  if (cached?.path === path) return cached.weights;
  const bytes = readFileSync(path);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== SILERO_MODEL_SHA256) {
    throw new EngineError('vad-model-invalid', 'The bundled voice model does not match the expected checksum and was not used.', {
      hint: 'Reinstall the package. The "threshold" and "auto-noise-floor" modes work without it.',
    });
  }
  try {
    const weights = parseSileroWeights(bytes);
    cached = { path, weights };
    return weights;
  } catch (error) {
    if (error instanceof VadModelError) throw new EngineError('vad-model-invalid', `The bundled voice model is unreadable: ${error.message}`, { cause: error });
    throw error;
  }
}
