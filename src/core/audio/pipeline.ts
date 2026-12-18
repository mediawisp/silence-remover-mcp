import { computeWindowDb, detectSilenceIntervals, estimateNoiseFloor, windowCount, type NoiseFloorEstimate, type SilenceInterval } from './analysis';
import { clipProtectionGain, downmixToMono, peakOf } from './pcm';
import { planAutoCuts } from './plan';
import { msToFrames } from './ranges';
import { renderResult, type RenderPlan } from './render';
import { Resampler } from './resample';
import type { DetectionConfig, ExportConfig, PcmSource, Segment } from './types';

/* ---------------------------------------------------------------------------------------------- */
/* Detection                                                                                       */
/* ---------------------------------------------------------------------------------------------- */

export interface DetectionOutput {
  /** Per-window dBFS, reused for the threshold display and for re-detection with other settings. */
  windowDb: Float32Array;
  silences: SilenceInterval[];
  cuts: Segment[];
  allSilent: boolean;
  /** Threshold actually applied (the estimator's value in auto mode). */
  thresholdDbUsed: number;
  noiseFloor: NoiseFloorEstimate | null;
}

/**
 * Re-run everything that depends on the settings from already computed window levels, which is
 * instantaneous (no PCM access), so dragging a slider never re-reads the audio.
 */
export function detectFromWindowDb(windowDb: Float32Array, frames: number, sampleRate: number, config: DetectionConfig, speechSilences?: SilenceInterval[]): DetectionOutput {
  let thresholdDbUsed = config.thresholdDbfs;
  let noiseFloor: NoiseFloorEstimate | null = null;
  if (config.mode === 'auto-noise-floor') {
    noiseFloor = estimateNoiseFloor(windowDb, sampleRate);
    thresholdDbUsed = noiseFloor.thresholdDb;
  }
  const minSilenceFrames = msToFrames(config.minSilenceMs, sampleRate);
  const silences =
    config.mode === 'vad' && speechSilences
      ? speechSilences.filter((s) => s.endFrame - s.startFrame >= minSilenceFrames)
      : detectSilenceIntervals(windowDb, { sampleRate, frames, thresholdDb: thresholdDbUsed, minSilenceFrames });
  const { cuts, allSilent } = planAutoCuts(silences, config, sampleRate, frames);
  return { windowDb, silences, cuts, allSilent, thresholdDbUsed, noiseFloor };
}

/** Synchronous convenience for tests and small clips; the worker slices the same primitives. */
export function analyzeSource(source: PcmSource): Float32Array {
  const n = windowCount(source.frames, source.sampleRate);
  const out = new Float32Array(n);
  computeWindowDb(source.channels, source.frames, source.sampleRate, 0, n, out, 0);
  return out;
}

export function detectAll(source: PcmSource, config: DetectionConfig): DetectionOutput {
  return detectFromWindowDb(analyzeSource(source), source.frames, source.sampleRate, config);
}

/* ---------------------------------------------------------------------------------------------- */
/* Export                                                                                          */
/* ---------------------------------------------------------------------------------------------- */

/**
 * MPEG-1 Layer III rates. Lower MPEG-2/2.5 rates are deliberately not used: they cap the bitrate at
 * 160 kbps, which would silently break the 192/256/320 kbps choices, so those sources are
 * up-sampled (band-limited, lossless in-band) to 44.1 or 48 kHz and the UI says so.
 */
export const MP3_SAMPLE_RATES = [32000, 44100, 48000] as const;

/** Nearest MPEG-1 rate that keeps the source's rate family (44.1k family vs 48k family). */
export function nearestMp3Rate(rate: number): number {
  if ((MP3_SAMPLE_RATES as readonly number[]).includes(rate)) return rate;
  return rate % 11025 === 0 ? 44100 : 48000;
}

export interface ExportLayout {
  outSampleRate: number;
  outChannels: number;
  outFrames: number;
  resample: boolean;
  /** MP3 cannot encode e.g. 96 kHz, so the rate is moved to the nearest supported one. */
  rateAdjustedForMp3: boolean;
}

export function planExportLayout(sourceRate: number, sourceChannels: number, resultFrames: number, cfg: ExportConfig): ExportLayout {
  let outSampleRate = cfg.sampleRate === 'source' ? sourceRate : cfg.sampleRate;
  let rateAdjustedForMp3 = false;
  if (cfg.format === 'mp3' && !(MP3_SAMPLE_RATES as readonly number[]).includes(outSampleRate)) {
    outSampleRate = nearestMp3Rate(outSampleRate);
    rateAdjustedForMp3 = true;
  }
  const outChannels = cfg.channels === 1 ? 1 : Math.min(2, sourceChannels);
  const resample = outSampleRate !== sourceRate;
  const outFrames = resample ? Resampler.outputLength(resultFrames, sourceRate, outSampleRate) : resultFrames;
  return { outSampleRate, outChannels, outFrames, resample, rateAdjustedForMp3 };
}

export interface ExportBlock {
  channels: Float32Array[];
  frames: number;
}

export interface IterateOptions {
  gain: number;
  /** Source-rate frames rendered per iteration. */
  blockFrames?: number;
  /** Awaited between blocks so a worker can process cancel messages; may throw to abort. */
  yieldToHost?: () => Promise<void>;
}

/**
 * Stream the final output blocks: render (with fades) -> mono mixdown -> resample -> gain. Output
 * sample counts add up to exactly `layout.outFrames`.
 */
export async function* iterateExportBlocks(source: PcmSource, plan: RenderPlan, layout: ExportLayout, options: IterateOptions): AsyncGenerator<ExportBlock> {
  const total = plan.timeMap.resultFrames;
  const block = options.blockFrames ?? Math.max(4096, source.sampleRate); // about one second
  const renderChannels = source.channels.length;
  const resamplers = layout.resample ? Array.from({ length: layout.outChannels }, () => new Resampler(source.sampleRate, layout.outSampleRate)) : null;
  let produced = 0;

  const emit = (chans: Float32Array[]): ExportBlock => {
    const frames = chans[0]?.length ?? 0;
    if (options.gain !== 1) {
      for (const ch of chans) for (let i = 0; i < ch.length; i++) ch[i]! *= options.gain;
    }
    produced += frames;
    return { channels: chans, frames };
  };

  for (let pos = 0; pos < total; pos += block) {
    const n = Math.min(block, total - pos);
    const chunk = Array.from({ length: renderChannels }, () => new Float32Array(n));
    renderResult(source.channels, plan, pos, n, chunk);
    let mixed: Float32Array[] = chunk;
    if (layout.outChannels === 1 && renderChannels > 1) mixed = [downmixToMono(chunk)];
    else if (layout.outChannels === 2 && renderChannels === 1) mixed = [chunk[0]!, chunk[0]!];
    else if (renderChannels > 2) mixed = chunk.slice(0, layout.outChannels);
    // Every output channel must be its own array because gain is applied in place (mono -> stereo
    // duplicates would otherwise share storage and be scaled twice).
    const finalChans = resamplers ? mixed.map((m, i) => resamplers[i]!.process(m)) : mixed.map((m, i) => (mixed.indexOf(m) === i ? m : m.slice()));
    if (finalChans[0] && finalChans[0].length > 0) yield emit(finalChans);
    if (options.yieldToHost) await options.yieldToHost();
  }
  if (resamplers) {
    const tails = resamplers.map((r) => r.flush());
    if (tails[0] && tails[0].length > 0) yield emit(tails);
  }
  // Defensive: guarantee the announced length even if rounding differs by a frame.
  if (produced !== layout.outFrames) {
    const diff = layout.outFrames - produced;
    if (diff > 0 && diff < 4) yield emit(Array.from({ length: layout.outChannels }, () => new Float32Array(diff)));
  }
}

/**
 * Peak of the final signal after resampling. Only a resampler can push a signal above full scale
 * (mixdown is an average and fades only attenuate), so this extra pass is skipped otherwise.
 */
export async function measureExportGain(
  source: PcmSource,
  plan: RenderPlan,
  layout: ExportLayout,
  yieldToHost?: () => Promise<void>,
  onProgress?: (fraction: number) => void,
): Promise<{ gain: number; peak: number }> {
  if (!layout.resample) {
    return { gain: 1, peak: 0 };
  }
  let peak = 0;
  let seen = 0;
  for await (const block of iterateExportBlocks(source, plan, layout, { gain: 1, yieldToHost })) {
    for (const ch of block.channels) peak = Math.max(peak, peakOf(ch));
    seen += block.frames;
    onProgress?.(Math.min(1, seen / Math.max(1, layout.outFrames)));
  }
  return { gain: clipProtectionGain(peak), peak };
}
