import { totalmem } from 'node:os';
import { EngineError } from './errors';

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

/**
 * Decoded audio is held as 32-bit float planar PCM, `frames x channels x 4` bytes, the same model as the web app. A file is
 * refused up front, with numbers and a way out, instead of letting the process die with an out-of-memory error halfway.
 *
 * The estimate is `PCM x PCM_PEAK_FACTOR + BASE_BYTES`. It is calibrated against the measured peak (resident set size and
 * peak memory footprint, whichever is larger) of whole read + detect + write runs, in threshold and voice-detection mode,
 * for 10 to 60 minutes of mono and stereo audio at 16, 44.1 and 48 kHz, and for ffmpeg-decoded input (`docs/performance.md`).
 * What the process needs on top of the audio is roughly constant (50 to 210 MB, mostly garbage the collector has not yet
 * returned), not a multiple of it, so the constant carries the weight and the factor stays close to 1. The tightest measured
 * run still came in 13 % below this estimate. `tests/unit/engine/memory.test.ts` pins the constants to the measurements.
 */
export const PCM_PEAK_FACTOR = 1.05;
export const BASE_BYTES = 288 * MIB;

export const MEMORY_ENV = 'MEDIAWISP_MAX_MEMORY_MB';

export function pcmBytes(frames: number, channels: number): number {
  return Math.ceil(frames) * channels * 4;
}

export function formatBytes(bytes: number): string {
  return bytes >= GIB ? `${(bytes / GIB).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / MIB))} MB`;
}

/**
 * How much memory one file may need: 40 % of the machine's RAM, between 1 and 8 GB, unless the caller says otherwise with
 * `MEDIAWISP_MAX_MEMORY_MB` (or `--max-memory-mb`). A bad value is ignored rather than crashing a long-running server.
 */
export function defaultMemoryLimitBytes(env: NodeJS.ProcessEnv = process.env): number {
  const requested = Number(env[MEMORY_ENV]);
  if (Number.isFinite(requested) && requested >= 64) return Math.floor(requested * MIB);
  return Math.round(Math.min(8 * GIB, Math.max(1 * GIB, totalmem() * 0.4)));
}

export interface MemoryCheck {
  ok: boolean;
  pcmBytes: number;
  peakBytes: number;
  limitBytes: number;
  /** Longest recording, in minutes, that fits at this rate and channel count. */
  maxMinutes: number;
}

export function checkMemory(input: { frames: number; channels: number; sampleRate: number }, limitBytes: number): MemoryCheck {
  const pcm = pcmBytes(input.frames, input.channels);
  const peak = Math.round(BASE_BYTES + pcm * PCM_PEAK_FACTOR);
  const perMinute = input.sampleRate * 60 * input.channels * 4 * PCM_PEAK_FACTOR;
  return { ok: peak <= limitBytes, pcmBytes: pcm, peakBytes: peak, limitBytes, maxMinutes: Math.max(0, Math.floor((limitBytes - BASE_BYTES) / perMinute)) };
}

export function assertMemory(input: { frames: number; channels: number; sampleRate: number }, limitBytes: number): MemoryCheck {
  const check = checkMemory(input, limitBytes);
  if (!check.ok) {
    throw new EngineError(
      'too-large',
      `This recording needs about ${formatBytes(check.peakBytes)} of memory to process (${formatBytes(check.pcmBytes)} of decoded audio), more than the ${formatBytes(limitBytes)} allowed. ` +
        `At this sample rate and channel count about ${check.maxMinutes} minutes fit.`,
      {
        hint:
          `Split the recording into shorter parts, for example: ffmpeg -i input.wav -f segment -segment_time ${Math.max(60, Math.floor(check.maxMinutes * 60 * 0.8))} -c copy part%03d.wav . ` +
          `Or raise the limit with ${MEMORY_ENV} (megabytes) if this machine has the memory.`,
      },
    );
  }
  return check;
}
