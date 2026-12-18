import { downmixToMono } from '../audio/pcm';
import { Resampler } from '../audio/resample';
import type { PcmSource } from '../audio/types';
import { SILERO_SAMPLE_RATE, SILERO_WINDOW, SileroVad, type RunOptions, type SileroWeights } from './silero';

/**
 * Speech probability for every 32 ms of a decoded file.
 *
 * The audio is mixed down to mono (the average of the channels), converted to 16 kHz in one-second blocks and fed
 * to the network as it is produced, so no second copy of the recording is ever held in memory. Only one float per
 * window is kept: an hour of audio is about 450 KB of probabilities.
 *
 * Known limit: channels that are exact opposites of each other cancel in the mix, and nothing is heard.
 */
export async function detectSpeechProbabilities(source: PcmSource, weights: SileroWeights, options: RunOptions = {}): Promise<Float32Array> {
  const { frames, sampleRate } = source;
  const expected = Math.ceil(Resampler.outputLength(frames, sampleRate, SILERO_SAMPLE_RATE) / SILERO_WINDOW);
  const probabilities = new Float32Array(expected + 2);
  const net = new SileroVad(weights);
  // Speech does not need the sharpest filter: a shorter kernel is about twice as fast and indistinguishable here.
  const resampler = new Resampler(sampleRate, SILERO_SAMPLE_RATE, { halfWidth: 8, beta: 8 });
  const block = Math.max(4096, sampleRate);

  let windows = 0;
  let pending = new Float32Array(0);
  const feed = (samples: Float32Array): void => {
    const merged = new Float32Array(pending.length + samples.length);
    merged.set(pending, 0);
    merged.set(samples, pending.length);
    let at = 0;
    while (merged.length - at >= SILERO_WINDOW) {
      probabilities[windows++] = net.process(merged, at);
      at += SILERO_WINDOW;
    }
    pending = merged.slice(at);
  };

  for (let pos = 0; pos < frames; pos += block) {
    const end = Math.min(frames, pos + block);
    const mono = downmixToMono(source.channels.map((channel) => channel.subarray(pos, end)));
    feed(resampler.process(mono));
    options.onProgress?.(end / frames);
    await options.yieldToHost?.();
  }
  feed(resampler.flush());
  if (pending.length > 0) {
    const last = new Float32Array(SILERO_WINDOW);
    last.set(pending);
    probabilities[windows++] = net.process(last, 0);
  }
  options.onProgress?.(1);
  return probabilities.slice(0, windows);
}
