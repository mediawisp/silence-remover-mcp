/**
 * Silero VAD (voice activity detection), 16 kHz model, as plain TypeScript.
 *
 * Silero VAD is MIT licensed, (c) 2020-present Silero Team (https://github.com/snakers4/silero-vad). Only its
 * weights are used; the network is small enough to evaluate here without a machine-learning runtime, which keeps
 * the lazily loaded part of the site at 1.2 MB instead of the several megabytes of WebAssembly a runtime needs, and
 * keeps the worker free of network access.
 *
 * The computation follows the 16 kHz branch of the official ONNX graph one operator at a time:
 *
 *   input   = 64 samples of context + 512 new samples (32 ms), reflect-padded on the right by 64
 *   STFT    = convolution with a fixed basis (258 filters of length 256, stride 128), magnitude of real/imag pairs
 *   encoder = 4 x (convolution, kernel 3, padding 1, ReLU) with strides 1, 2, 2, 1
 *   decoder = one LSTM cell (128 units), ReLU, 1x1 convolution, sigmoid
 *
 * `tests/unit/vad/silero.test.ts` checks every output against the probabilities that onnxruntime produced for
 * the same input (`scripts/vad/extract_silero.py` writes them).
 */

export const SILERO_SAMPLE_RATE = 16000;
/** New samples per decision: 32 ms. */
export const SILERO_WINDOW = 512;
const CONTEXT = 64;
const HIDDEN = 128;
const BINS = 129;
const FILTER = 256;
const HOP = 128;
const PADDED = SILERO_WINDOW + CONTEXT + 64; // 640
const FRAMES = (PADDED - FILTER) / HOP + 1; // 4

const MAGIC = 'ASRV';
const FORMAT_VERSION = 1;
const HEADER_BYTES = 16;

/** [name, element count] in file order. */
const LAYOUT = [
  ['stft', 2 * BINS * FILTER],
  ['enc0w', 128 * 129 * 3],
  ['enc0b', 128],
  ['enc1w', 64 * 128 * 3],
  ['enc1b', 64],
  ['enc2w', 64 * 64 * 3],
  ['enc2b', 64],
  ['enc3w', 128 * 64 * 3],
  ['enc3b', 128],
  ['rnnIh', 4 * HIDDEN * HIDDEN],
  ['rnnHh', 4 * HIDDEN * HIDDEN],
  ['rnnBIh', 4 * HIDDEN],
  ['rnnBHh', 4 * HIDDEN],
  ['decW', HIDDEN],
  ['decB', 1],
] as const;

type TensorName = (typeof LAYOUT)[number][0];
export type SileroWeights = Readonly<Record<TensorName, Float32Array>> & { readonly gateBias: Float32Array };

export const SILERO_WEIGHT_FLOATS = LAYOUT.reduce((sum, [, count]) => sum + count, 0);
export const SILERO_WEIGHT_BYTES = HEADER_BYTES + 4 * SILERO_WEIGHT_FLOATS;

export class VadModelError extends Error {
  readonly code = 'vad-model-invalid';
  constructor(message: string) {
    super(message);
    this.name = 'VadModelError';
  }
}

/** Reads the weight file written by `scripts/vad/extract_silero.py` and refuses anything else. */
export function parseSileroWeights(input: ArrayBuffer | ArrayBufferView): SileroWeights {
  const bytes = ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
  if (bytes.byteLength !== SILERO_WEIGHT_BYTES) throw new VadModelError(`The voice model has the wrong size (${bytes.byteLength} bytes, expected ${SILERO_WEIGHT_BYTES}).`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
  if (magic !== MAGIC) throw new VadModelError('The voice model file is not recognised.');
  if (view.getUint32(4, true) !== FORMAT_VERSION) throw new VadModelError('The voice model file has an unknown version.');
  if (view.getUint32(8, true) !== SILERO_WEIGHT_FLOATS) throw new VadModelError('The voice model file is incomplete.');

  // Copy so the arrays are aligned whatever the offset of the incoming bytes was.
  const floats = new Float32Array(SILERO_WEIGHT_FLOATS);
  new Uint8Array(floats.buffer).set(bytes.subarray(HEADER_BYTES));
  const out = {} as Record<TensorName, Float32Array>;
  let at = 0;
  for (const [name, count] of LAYOUT) {
    out[name] = floats.subarray(at, at + count);
    at += count;
  }
  for (let i = 0; i < floats.length; i += 1) if (!Number.isFinite(floats[i]!)) throw new VadModelError('The voice model file contains invalid numbers.');
  const gateBias = new Float32Array(4 * HIDDEN);
  for (let i = 0; i < gateBias.length; i += 1) gateBias[i] = out.rnnBIh[i]! + out.rnnBHh[i]!;
  return { ...out, gateBias };
}

/** Dot product of two float32 ranges whose length is a multiple of 4. */
function dot(a: Float32Array, ai: number, b: Float32Array, bi: number, n: number): number {
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  for (let i = 0; i < n; i += 4) {
    s0 += a[ai + i]! * b[bi + i]!;
    s1 += a[ai + i + 1]! * b[bi + i + 1]!;
    s2 += a[ai + i + 2]! * b[bi + i + 2]!;
    s3 += a[ai + i + 3]! * b[bi + i + 3]!;
  }
  return s0 + s1 + (s2 + s3);
}

/**
 * First encoder layer: kernel 3, padding 1, stride 1 over exactly four time steps, then ReLU. Computing the four
 * outputs together reuses every weight four times, which makes this the fastest way to run the biggest layer.
 */
function conv0Relu(input: Float32Array, weight: Float32Array, bias: Float32Array, output: Float32Array): void {
  for (let o = 0; o < 128; o += 1) {
    const wBase = o * BINS * 3;
    let a0 = bias[o]!;
    let a1 = a0;
    let a2 = a0;
    let a3 = a0;
    for (let i = 0; i < BINS; i += 1) {
      const w = wBase + i * 3;
      const w0 = weight[w]!;
      const w1 = weight[w + 1]!;
      const w2 = weight[w + 2]!;
      const x = i * 4;
      const x0 = input[x]!;
      const x1 = input[x + 1]!;
      const x2 = input[x + 2]!;
      const x3 = input[x + 3]!;
      a0 += w1 * x0 + w2 * x1;
      a1 += w0 * x0 + w1 * x1 + w2 * x2;
      a2 += w0 * x1 + w1 * x2 + w2 * x3;
      a3 += w0 * x2 + w1 * x3;
    }
    const at = o * 4;
    output[at] = a0 > 0 ? a0 : 0;
    output[at + 1] = a1 > 0 ? a1 : 0;
    output[at + 2] = a2 > 0 ? a2 : 0;
    output[at + 3] = a3 > 0 ? a3 : 0;
  }
}

/** Kernel 3, padding 1, then ReLU. `input` and `output` are laid out [channel][time]. */
function convRelu(
  input: Float32Array,
  inChannels: number,
  inLength: number,
  weight: Float32Array,
  bias: Float32Array,
  outChannels: number,
  stride: number,
  output: Float32Array,
  outLength: number,
): void {
  for (let o = 0; o < outChannels; o += 1) {
    const wBase = o * inChannels * 3;
    for (let t = 0; t < outLength; t += 1) {
      const center = t * stride;
      const hasLeft = center - 1 >= 0;
      const hasRight = center + 1 < inLength;
      let acc = bias[o]!;
      for (let i = 0; i < inChannels; i += 1) {
        const w = wBase + i * 3;
        const x = i * inLength + center;
        if (hasLeft) acc += weight[w]! * input[x - 1]!;
        acc += weight[w + 1]! * input[x]!;
        if (hasRight) acc += weight[w + 2]! * input[x + 1]!;
      }
      output[o * outLength + t] = acc > 0 ? acc : 0;
    }
  }
}

const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

/** One recurrent evaluation context: feed consecutive 512-sample windows of one signal, in order. */
export class SileroVad {
  private readonly h = new Float32Array(HIDDEN);
  private readonly c = new Float32Array(HIDDEN);
  private readonly context = new Float32Array(CONTEXT);
  private readonly padded = new Float32Array(PADDED);
  private readonly filtered = new Float32Array(2 * BINS * FRAMES);
  private readonly spectrum = new Float32Array(BINS * FRAMES);
  private readonly e0 = new Float32Array(128 * 4);
  private readonly e1 = new Float32Array(64 * 2);
  private readonly e2 = new Float32Array(64);
  private readonly e3 = new Float32Array(128);
  private readonly gates = new Float32Array(4 * HIDDEN);

  private readonly w: SileroWeights;

  constructor(weights: SileroWeights) {
    this.w = weights;
  }

  /** Back to the start of a new recording. */
  reset(): void {
    this.h.fill(0);
    this.c.fill(0);
    this.context.fill(0);
  }

  /** The recurrent state, for tests. */
  state(): { h: Float32Array; c: Float32Array } {
    return { h: this.h.slice(), c: this.c.slice() };
  }

  /** Speech probability (0..1) of the 512 samples starting at `samples[offset]`. */
  process(samples: Float32Array, offset = 0): number {
    const { w, padded } = this;
    if (offset < 0 || offset + SILERO_WINDOW > samples.length) throw new RangeError('A voice-detection window needs 512 samples.');

    // 64 samples of context, 512 new samples, then 64 reflected samples (the last sample is not repeated).
    padded.set(this.context, 0);
    for (let i = 0; i < SILERO_WINDOW; i += 1) padded[CONTEXT + i] = samples[offset + i]!;
    const end = CONTEXT + SILERO_WINDOW;
    for (let k = 0; k < 64; k += 1) padded[end + k] = padded[end - 2 - k]!;
    for (let i = 0; i < CONTEXT; i += 1) this.context[i] = padded[SILERO_WINDOW + i]!;

    // Short-time spectrum: magnitude of the real and imaginary filter outputs. Each filter is applied to the four
    // overlapping frames in one pass over its weights.
    const { spectrum, filtered } = this;
    for (let f = 0; f < 2 * BINS; f += 1) {
      const base = f * FILTER;
      let a0 = 0;
      let a1 = 0;
      let a2 = 0;
      let a3 = 0;
      for (let n = 0; n < FILTER; n += 1) {
        const wv = w.stft[base + n]!;
        a0 += wv * padded[n]!;
        a1 += wv * padded[HOP + n]!;
        a2 += wv * padded[2 * HOP + n]!;
        a3 += wv * padded[3 * HOP + n]!;
      }
      const at = f * FRAMES;
      filtered[at] = a0;
      filtered[at + 1] = a1;
      filtered[at + 2] = a2;
      filtered[at + 3] = a3;
    }
    for (let i = 0; i < BINS * FRAMES; i += 1) {
      const re = filtered[i]!;
      const im = filtered[BINS * FRAMES + i]!;
      spectrum[i] = Math.sqrt(re * re + im * im);
    }

    conv0Relu(spectrum, w.enc0w, w.enc0b, this.e0);
    convRelu(this.e0, 128, 4, w.enc1w, w.enc1b, 64, 2, this.e1, 2);
    convRelu(this.e1, 64, 2, w.enc2w, w.enc2b, 64, 2, this.e2, 1);
    convRelu(this.e2, 64, 1, w.enc3w, w.enc3b, 128, 1, this.e3, 1);

    // LSTM cell; gate order is input, forget, cell candidate, output.
    const { gates, h, c, e3 } = this;
    for (let r = 0; r < 4 * HIDDEN; r += 1) gates[r] = w.gateBias[r]! + dot(w.rnnIh, r * HIDDEN, e3, 0, HIDDEN) + dot(w.rnnHh, r * HIDDEN, h, 0, HIDDEN);
    let out = w.decB[0]!;
    for (let j = 0; j < HIDDEN; j += 1) {
      const input = sigmoid(gates[j]!);
      const forget = sigmoid(gates[HIDDEN + j]!);
      const candidate = Math.tanh(gates[2 * HIDDEN + j]!);
      const output = sigmoid(gates[3 * HIDDEN + j]!);
      const cell = forget * c[j]! + input * candidate;
      const hidden = output * Math.tanh(cell);
      c[j] = cell;
      h[j] = hidden;
      if (hidden > 0) out += w.decW[j]! * hidden;
    }
    return sigmoid(out);
  }
}

export interface RunOptions {
  /** Awaited every few windows so a worker can process messages (cancel) and the page can repaint. May throw to abort. */
  yieldToHost?: () => Promise<void>;
  onProgress?: (fraction: number) => void;
}

/** Windows between two calls to `yieldToHost`: about 0.5 s of audio. */
const YIELD_EVERY = 16;

/** Speech probability for each 32 ms window of a 16 kHz mono signal; the last window is zero padded. */
export async function runSilero(samples: Float32Array, weights: SileroWeights, options: RunOptions = {}): Promise<Float32Array> {
  const windows = Math.ceil(samples.length / SILERO_WINDOW);
  const out = new Float32Array(windows);
  const net = new SileroVad(weights);
  const tail = new Float32Array(SILERO_WINDOW);
  for (let w = 0; w < windows; w += 1) {
    const at = w * SILERO_WINDOW;
    if (at + SILERO_WINDOW <= samples.length) {
      out[w] = net.process(samples, at);
    } else {
      tail.fill(0);
      tail.set(samples.subarray(at));
      out[w] = net.process(tail, 0);
    }
    if ((w + 1) % YIELD_EVERY === 0) {
      options.onProgress?.((w + 1) / windows);
      await options.yieldToHost?.();
    }
  }
  options.onProgress?.(1);
  return out;
}
