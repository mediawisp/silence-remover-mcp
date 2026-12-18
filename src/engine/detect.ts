import { performance } from 'node:perf_hooks';
import {
  computeWindowDb,
  detectFromWindowDb,
  estimateNoiseFloor,
  windowCount,
  type DetectionConfig,
  type DetectionOutput,
  type NoiseFloorEstimate,
  type PcmSource,
} from '../core/audio';
import { detectSpeechProbabilities, speechSilenceIntervals, summarizeSpeech } from '../core/vad';
import type { ResolvedContext } from './context';
import { loadSileroWeights } from './vad-model';

export interface DetectionRun {
  detection: DetectionOutput;
  /** The estimator's view of the recording. In "auto-noise-floor" mode it decided the threshold; in the others it is advice. */
  noiseFloor: NoiseFloorEstimate;
  /** Share of the recording that is speech (0..1); only in mode "vad". */
  speechShare: number | null;
  detectMs: number;
}

/** Windows per block when measuring levels (about 80 s of audio), so a long file never blocks the event loop for long. */
const LEVEL_BLOCK = 4096;

/**
 * Where the silences are, with the same primitives the web app runs: window levels, then (for "vad") speech probabilities
 * from the pure-TypeScript Silero network, then `detectFromWindowDb`, which turns them into cuts.
 */
export async function runDetection(source: PcmSource, config: DetectionConfig, ctx: ResolvedContext): Promise<DetectionRun> {
  const started = performance.now();
  const useVad = config.mode === 'vad';
  // In "vad" mode the speech pass takes nearly all of the time, so the level pass only gets a sliver of the progress bar.
  const levelShare = useVad ? 0.05 : 1;

  const windows = windowCount(source.frames, source.sampleRate);
  const windowDb = new Float32Array(windows);
  for (let start = 0; start < windows; start += LEVEL_BLOCK) {
    const end = Math.min(windows, start + LEVEL_BLOCK);
    computeWindowDb(source.channels, source.frames, source.sampleRate, start, end, windowDb, start);
    ctx.report('detecting', (end / windows) * levelShare);
    await ctx.yieldToHost();
  }

  let speechSilences: ReturnType<typeof speechSilenceIntervals> | undefined;
  let speechShare: number | null = null;
  if (useVad) {
    const weights = loadSileroWeights();
    const probabilities = await detectSpeechProbabilities(source, weights, {
      onProgress: (fraction) => ctx.report('detecting', levelShare + fraction * (1 - levelShare)),
      yieldToHost: ctx.yieldToHost,
    });
    speechSilences = speechSilenceIntervals(probabilities, source.frames, source.sampleRate, config.vadSensitivity);
    speechShare = summarizeSpeech(probabilities, config.vadSensitivity).speechShare;
  }

  const detection = detectFromWindowDb(windowDb, source.frames, source.sampleRate, config, speechSilences);
  const noiseFloor = detection.noiseFloor ?? estimateNoiseFloor(windowDb, source.sampleRate);
  ctx.report('detecting', 1);
  return { detection, noiseFloor, speechShare, detectMs: performance.now() - started };
}
