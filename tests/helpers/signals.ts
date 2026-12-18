import type { PcmSource } from '@/core/audio';

/** Deterministic helpers that build small synthetic clips for algorithm tests. */

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type Piece =
  { kind: 'tone'; seconds: number; amp?: number; freq?: number } | { kind: 'silence'; seconds: number } | { kind: 'noise'; seconds: number; amp: number; seed?: number };

/** Mono clip built from pieces. Piece boundaries are exact sample counts. */
export function buildMono(sampleRate: number, pieces: Piece[]): PcmSource {
  const lengths = pieces.map((p) => Math.round(p.seconds * sampleRate));
  const frames = lengths.reduce((a, b) => a + b, 0);
  const data = new Float32Array(frames);
  let pos = 0;
  pieces.forEach((p, i) => {
    const n = lengths[i]!;
    if (p.kind === 'tone') {
      const amp = p.amp ?? 0.3;
      const freq = p.freq ?? 440;
      for (let k = 0; k < n; k++) data[pos + k] = amp * Math.sin((2 * Math.PI * freq * (pos + k)) / sampleRate);
    } else if (p.kind === 'noise') {
      const rnd = mulberry32(p.seed ?? 7);
      for (let k = 0; k < n; k++) data[pos + k] = p.amp * (rnd() * 2 - 1) * Math.sqrt(3); // RMS == amp
    }
    pos += n;
  });
  return { sampleRate, channels: [data], frames };
}

export function stereoFrom(left: Float32Array, right: Float32Array, sampleRate: number): PcmSource {
  return { sampleRate, channels: [left, right], frames: left.length };
}

export const dbToAmp = (db: number) => 10 ** (db / 20);

export function rms(data: Float32Array, from = 0, to = data.length): number {
  let s = 0;
  for (let i = from; i < to; i++) s += data[i]! * data[i]!;
  return Math.sqrt(s / Math.max(1, to - from));
}
