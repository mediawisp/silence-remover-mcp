import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resampleAll } from '@/core/audio';
import { SILERO_WEIGHT_BYTES, SILERO_WINDOW, SileroVad, VadModelError, detectSpeechProbabilities, parseSileroWeights, runSilero } from '@/core/vad';

const root = process.cwd();
const modelBytes = readFileSync(join(root, 'assets', 'silero-vad-16k.bin'));
const reference = JSON.parse(readFileSync(join(root, 'tests', 'fixtures', 'vad', 'silero-reference.json'), 'utf8')) as {
  speechLike: { windows: number; probabilities: number[]; checkpoints: Record<string, { h: number[]; c: number[] }> };
  harsh: { probabilities: number[] };
};

const RATE = 16000;

/** Same formula as `test_signal` in scripts/vad/extract_silero.py: a gliding harmonic "voice" in syllable bursts plus faint noise. */
function speechLike(windows: number): Float32Array {
  const out = new Float32Array(windows * SILERO_WINDOW);
  let seed = 12345;
  let phase = 0;
  for (let i = 0; i < out.length; i += 1) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const noise = (seed / 4294967296 - 0.5) * 2;
    const t = i / RATE;
    const f0 = 150 + 40 * Math.sin(2 * Math.PI * 0.7 * t);
    phase += (2 * Math.PI * f0) / RATE;
    let voiced = 0;
    for (let h = 1; h <= 12; h += 1) voiced += Math.sin(h * phase) / h ** 1.2;
    const cycle = t % 0.7;
    const env = cycle >= 0.45 ? 0 : Math.sin((Math.PI * cycle) / 0.45) ** 0.5;
    out[i] = 0.35 * env * voiced + 0.004 * noise;
  }
  return out;
}

/** Digital silence, full-scale noise, digital silence: the same recipe as the "harsh" input of the extraction script. */
function harshSignal(): Float32Array {
  const out = new Float32Array(20 * SILERO_WINDOW);
  let seed = 987654321;
  for (let i = 0; i < 8 * SILERO_WINDOW; i += 1) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    out[8 * SILERO_WINDOW + i] = (seed / 4294967296 - 0.5) * 2;
  }
  return out;
}

const weights = parseSileroWeights(modelBytes);

describe('Silero VAD weights', () => {
  it('has the size and layout the extraction script writes', () => {
    expect(modelBytes.byteLength).toBe(SILERO_WEIGHT_BYTES);
  });

  it('refuses files that are not exactly the expected model', () => {
    expect(() => parseSileroWeights(modelBytes.subarray(0, modelBytes.byteLength - 4))).toThrow(VadModelError);
    const wrongMagic = new Uint8Array(modelBytes);
    wrongMagic[0] = 0x58;
    expect(() => parseSileroWeights(wrongMagic)).toThrow(/not recognised/);
    const wrongVersion = new Uint8Array(modelBytes);
    wrongVersion[4] = 9;
    expect(() => parseSileroWeights(wrongVersion)).toThrow(/version/);
    const wrongCount = new Uint8Array(modelBytes);
    wrongCount[8] = wrongCount[8]! ^ 1;
    expect(() => parseSileroWeights(wrongCount)).toThrow(/incomplete/);
    const notANumber = new Uint8Array(modelBytes);
    new DataView(notANumber.buffer).setUint32(100, 0x7fc00000, true);
    expect(() => parseSileroWeights(notANumber)).toThrow(/invalid numbers/);
  });

  it('reads bytes at any alignment', () => {
    const shifted = new Uint8Array(modelBytes.byteLength + 3);
    shifted.set(modelBytes, 3);
    const parsed = parseSileroWeights(shifted.subarray(3));
    expect(parsed.stft[1000]).toBe(weights.stft[1000]);
  });
});

describe('Silero VAD network', () => {
  it('reproduces onnxruntime on a speech-like signal, window by window', async () => {
    const signal = speechLike(reference.speechLike.windows);
    const probabilities = await runSilero(signal, weights);
    expect(probabilities).toHaveLength(reference.speechLike.windows);
    let worst = 0;
    for (let w = 0; w < probabilities.length; w += 1) worst = Math.max(worst, Math.abs(probabilities[w]! - reference.speechLike.probabilities[w]!));
    expect(worst).toBeLessThan(2e-4);
    // The reference covers both ends of the range, so a network that always answered "speech" or "silence" would fail.
    expect(Math.max(...reference.speechLike.probabilities)).toBeGreaterThan(0.9);
    expect(Math.min(...reference.speechLike.probabilities)).toBeLessThan(0.01);
  });

  it('keeps the recurrent state in step with onnxruntime', () => {
    const signal = speechLike(reference.speechLike.windows);
    const net = new SileroVad(weights);
    for (let w = 0; w < reference.speechLike.windows; w += 1) {
      net.process(signal, w * SILERO_WINDOW);
      const checkpoint = reference.speechLike.checkpoints[String(w)];
      if (!checkpoint) continue;
      const { h, c } = net.state();
      let worst = 0;
      for (let j = 0; j < 128; j += 1) worst = Math.max(worst, Math.abs(h[j]! - checkpoint.h[j]!), Math.abs(c[j]! - checkpoint.c[j]!));
      expect(worst, `state after window ${w}`).toBeLessThan(2e-4);
    }
  });

  it('answers the same after a reset, and different windows give different answers', () => {
    const signal = speechLike(20);
    const net = new SileroVad(weights);
    const first = Array.from({ length: 20 }, (_, w) => net.process(signal, w * SILERO_WINDOW));
    net.reset();
    const second = Array.from({ length: 20 }, (_, w) => net.process(signal, w * SILERO_WINDOW));
    expect(second).toEqual(first);
    expect(new Set(first.map((p) => p.toFixed(4))).size).toBeGreaterThan(10);
  });

  it('matches onnxruntime on digital silence and full-scale noise too', async () => {
    const probabilities = await runSilero(harshSignal(), weights);
    expect(probabilities).toHaveLength(reference.harsh.probabilities.length);
    let worst = 0;
    for (let w = 0; w < probabilities.length; w += 1) {
      const p = probabilities[w]!;
      expect(p >= 0 && p <= 1).toBe(true);
      worst = Math.max(worst, Math.abs(p - reference.harsh.probabilities[w]!));
    }
    expect(worst).toBeLessThan(2e-4);
    // Digital silence is not speech.
    expect(Math.max(...probabilities.slice(0, 8))).toBeLessThan(0.05);
  });

  it('pads the last partial window with zeros and reports progress', async () => {
    const signal = speechLike(5).subarray(0, 5 * SILERO_WINDOW - 100);
    const progress: number[] = [];
    const probabilities = await runSilero(signal, weights, { onProgress: (f) => progress.push(f) });
    expect(probabilities).toHaveLength(5);
    expect(progress.at(-1)).toBe(1);
  });

  it('stops when the host aborts', async () => {
    const signal = speechLike(64);
    let calls = 0;
    await expect(
      runSilero(signal, weights, {
        yieldToHost: async () => {
          calls += 1;
          if (calls === 2) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
        },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toBe(2);
  });
});

describe('detectSpeechProbabilities', () => {
  it('gives the same answer for a 16 kHz file as the network does directly', async () => {
    const signal = speechLike(40);
    const direct = await runSilero(signal, weights);
    const viaSource = await detectSpeechProbabilities({ sampleRate: RATE, frames: signal.length, channels: [signal] }, weights);
    expect(viaSource).toHaveLength(direct.length);
    for (let w = 0; w < direct.length; w += 1) expect(viaSource[w]).toBeCloseTo(direct[w]!, 5);
  });

  it('follows speech through resampling and a stereo mixdown', async () => {
    const signal = speechLike(60);
    const direct = await runSilero(signal, weights);
    for (const rate of [44100, 48000, 22050]) {
      const up = resampleAll(signal, RATE, rate);
      const probabilities = await detectSpeechProbabilities({ sampleRate: rate, frames: up.length, channels: [up, up.slice()] }, weights);
      expect(Math.abs(probabilities.length - direct.length)).toBeLessThanOrEqual(1);
      let sum = 0;
      let agree = 0;
      const n = Math.min(direct.length, probabilities.length);
      for (let w = 0; w < n; w += 1) {
        sum += Math.abs(probabilities[w]! - direct[w]!);
        if (probabilities[w]! >= 0.5 === direct[w]! >= 0.5) agree += 1;
      }
      // A synthetic voice sits close to the decision boundary, so this is a loose bound; the decisions must still agree.
      expect(sum / n, `mean difference at ${rate} Hz`).toBeLessThan(0.05);
      expect(agree / n, `decisions that agree at ${rate} Hz`).toBeGreaterThan(0.95);
    }
  });

  it('handles a file shorter than one window', async () => {
    const probabilities = await detectSpeechProbabilities({ sampleRate: 44100, frames: 300, channels: [new Float32Array(300)] }, weights);
    expect(probabilities).toHaveLength(1);
  });
});
