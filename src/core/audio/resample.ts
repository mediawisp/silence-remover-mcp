/**
 * Streaming polyphase windowed-sinc resampler (Kaiser window). One instance handles one channel and
 * can be fed arbitrary block sizes; `flush()` emits the tail so the total number of output frames is
 * exactly `round(inputFrames * toRate / fromRate)`.
 */

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}

function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  const q = (x * x) / 4;
  for (let k = 1; k < 60; k++) {
    term *= q / (k * k);
    sum += term;
    if (term < sum * 1e-16) break;
  }
  return sum;
}

export interface ResamplerOptions {
  /** Kernel half width in input samples at unity ratio. Larger is sharper and slower. */
  halfWidth?: number;
  /** Kaiser beta, about 9 gives roughly 90 dB of stopband attenuation. */
  beta?: number;
}

export class Resampler {
  readonly fromRate: number;
  readonly toRate: number;
  private readonly identity: boolean;
  private readonly L: number;
  private readonly M: number;
  private readonly H: number;
  private readonly taps: Float32Array;
  private buf: Float32Array;
  /** Global index of buf[0] in the input stream. */
  private bufStart: number;
  private inCount = 0;
  private outIndex = 0;

  constructor(fromRate: number, toRate: number, options: ResamplerOptions = {}) {
    if (!(fromRate > 0) || !(toRate > 0)) throw new RangeError('Sample rates must be positive');
    this.fromRate = fromRate;
    this.toRate = toRate;
    const g = gcd(Math.round(fromRate), Math.round(toRate));
    this.L = Math.round(toRate) / g;
    this.M = Math.round(fromRate) / g;
    this.identity = this.L === this.M;
    const halfWidth = options.halfWidth ?? 16;
    const beta = options.beta ?? 9;
    const scale = Math.max(1, this.M / this.L);
    this.H = Math.ceil(halfWidth * scale);
    const H = this.H;
    const cutoff = Math.min(1, this.L / this.M) * 0.985;
    this.taps = new Float32Array(this.L * 2 * H);
    if (!this.identity) {
      const i0Beta = besselI0(beta);
      for (let p = 0; p < this.L; p++) {
        const frac = p / this.L;
        let sum = 0;
        for (let k = -H + 1; k <= H; k++) {
          const t = k - frac;
          const x = Math.PI * cutoff * t;
          const sinc = x === 0 ? 1 : Math.sin(x) / x;
          const r = t / H;
          const win = Math.abs(r) >= 1 ? 0 : besselI0(beta * Math.sqrt(1 - r * r)) / i0Beta;
          const v = cutoff * sinc * win;
          this.taps[p * 2 * H + (k + H - 1)] = v;
          sum += v;
        }
        for (let k = 0; k < 2 * H; k++) this.taps[p * 2 * H + k]! /= sum;
      }
    }
    this.buf = new Float32Array(H - 1); // leading zeros = signal before the start
    this.bufStart = -(H - 1);
  }

  /** Output frames expected for `inputFrames` input frames. */
  static outputLength(inputFrames: number, fromRate: number, toRate: number): number {
    return Math.round((inputFrames * toRate) / fromRate);
  }

  process(input: Float32Array): Float32Array {
    if (this.identity) {
      this.inCount += input.length;
      this.outIndex += input.length;
      return input;
    }
    this.inCount += input.length;
    const merged = new Float32Array(this.buf.length + input.length);
    merged.set(this.buf, 0);
    merged.set(input, this.buf.length);
    this.buf = merged;
    return this.emit(Number.POSITIVE_INFINITY);
  }

  flush(): Float32Array {
    if (this.identity) return new Float32Array(0);
    const pad = new Float32Array(this.H + 1);
    const merged = new Float32Array(this.buf.length + pad.length);
    merged.set(this.buf, 0);
    merged.set(pad, this.buf.length);
    this.buf = merged;
    const total = Resampler.outputLength(this.inCount, this.fromRate, this.toRate);
    return this.emit(total);
  }

  private emit(limit: number): Float32Array {
    const { L, M, H, taps } = this;
    const lastIndex = this.bufStart + this.buf.length; // exclusive end of known input
    // Count first so the result is allocated exactly once.
    let j = this.outIndex;
    let count = 0;
    for (;;) {
      if (j >= limit) break;
      const n0 = Math.floor((j * M) / L);
      if (n0 + H >= lastIndex) break;
      count++;
      j++;
    }
    const result = new Float32Array(count);
    j = this.outIndex;
    for (let o = 0; o < count; o++, j++) {
      const pos = j * M;
      const n0 = Math.floor(pos / L);
      const p = pos - n0 * L;
      const base = n0 - H + 1 - this.bufStart;
      const tapBase = p * 2 * H;
      let acc = 0;
      for (let k = 0; k < 2 * H; k++) acc += this.buf[base + k]! * taps[tapBase + k]!;
      result[o] = acc;
    }
    this.outIndex = j;
    // Drop input no longer needed.
    const nextN0 = Math.floor((j * M) / L);
    const keepFrom = Math.max(this.bufStart, nextN0 - H + 1);
    if (keepFrom > this.bufStart) {
      this.buf = this.buf.slice(keepFrom - this.bufStart);
      this.bufStart = keepFrom;
    }
    return result;
  }
}

/** One-shot helper for tests and small clips. */
export function resampleAll(input: Float32Array, fromRate: number, toRate: number, options?: ResamplerOptions): Float32Array {
  const r = new Resampler(fromRate, toRate, options);
  const a = r.process(input);
  const b = r.flush();
  const out = new Float32Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}
