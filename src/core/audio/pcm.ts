/** Mixdown, clipping protection and 16-bit conversion helpers shared by every encoder. */

/** Average of all channels. An average can never exceed the loudest input, so mixdown cannot clip. */
export function downmixToMono(channels: readonly Float32Array[]): Float32Array {
  const first = channels[0];
  if (!first) return new Float32Array(0);
  if (channels.length === 1) return first;
  const out = new Float32Array(first.length);
  const inv = 1 / channels.length;
  for (let c = 0; c < channels.length; c++) {
    const data = channels[c]!;
    for (let i = 0; i < out.length; i++) out[i]! += data[i]! * inv;
  }
  return out;
}

export function peakOf(data: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < data.length; i++) {
    const v = Math.abs(data[i]!);
    if (v > peak) peak = v;
  }
  return peak;
}

/** Ceiling used when a peak above full scale has to be scaled back (-0.1 dBFS headroom). */
export const CLIP_CEILING = 0.989;

/** Gain needed so that `peak` does not exceed the ceiling; 1 when no reduction is necessary. */
export function clipProtectionGain(peak: number): number {
  return peak > 1 ? CLIP_CEILING / peak : 1;
}

export function scaleInPlace(data: Float32Array, gain: number): void {
  if (gain === 1) return;
  for (let i = 0; i < data.length; i++) data[i]! *= gain;
}

/** Deterministic xorshift32 so dithered output is reproducible in tests. */
export class DitherRng {
  private state: number;
  constructor(seed = 0x9e3779b9) {
    this.state = seed >>> 0 || 1;
  }
  /** Uniform in [-0.5, 0.5). */
  next(): number {
    let x = this.state;
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    this.state = x;
    return x / 4294967296 - 0.5;
  }
}

export interface Pcm16Result {
  /** Samples that had to be hard-clamped to the 16-bit range. */
  clipped: number;
}

/**
 * Interleave planar float channels into 16-bit samples. With a `dither` generator, triangular
 * (TPDF, +-1 LSB) dither is added before rounding, which decorrelates quantisation error for
 * sources that are not already 16-bit. Pass `null` for bit-transparent conversion.
 */
export function floatToPcm16(channels: readonly Float32Array[], frames: number, out: Int16Array, dither: DitherRng | null): Pcm16Result {
  const n = channels.length;
  let clipped = 0;
  for (let c = 0; c < n; c++) {
    const data = channels[c]!;
    for (let i = 0; i < frames; i++) {
      let v = data[i]!;
      if (v - v !== 0) v = 0;
      let s = v * 32768;
      if (dither) s += dither.next() + dither.next();
      s = Math.round(s);
      if (s > 32767) {
        s = 32767;
        clipped++;
      } else if (s < -32768) {
        s = -32768;
        clipped++;
      }
      out[i * n + c] = s;
    }
  }
  return { clipped };
}

export function int16ToFloat(src: Int16Array, channels: number): Float32Array[] {
  const frames = Math.floor(src.length / channels);
  const out = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) out[c]![i] = src[i * channels + c]! / 32768;
  return out;
}
