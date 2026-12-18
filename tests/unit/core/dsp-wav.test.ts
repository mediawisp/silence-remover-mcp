import { describe, expect, it } from 'vitest';
import {
  CLIP_CEILING,
  CoreError,
  DitherRng,
  Resampler,
  TimeMap,
  WAV_HEADER_BYTES,
  WavWriter,
  assertWavFits,
  buildWavHeader,
  clipProtectionGain,
  decodeWav,
  downmixToMono,
  floatToPcm16,
  iterateExportBlocks,
  measureExportGain,
  parseWav,
  planExportLayout,
  resampleAll,
  validateWrittenWav,
  type ExportConfig,
} from '@/core/audio';

const sine = (n: number, rate: number, freq: number, amp = 0.5) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * freq * i) / rate));

describe('resampler', () => {
  const chunked = (input: Float32Array, from: number, to: number, sizes: number[]) => {
    const r = new Resampler(from, to);
    const parts: Float32Array[] = [];
    let pos = 0;
    let i = 0;
    while (pos < input.length) {
      const n = Math.min(sizes[i++ % sizes.length]!, input.length - pos);
      parts.push(r.process(input.subarray(pos, pos + n)));
      pos += n;
    }
    parts.push(r.flush());
    const out = new Float32Array(parts.reduce((s, p) => s + p.length, 0));
    let o = 0;
    for (const p of parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  };

  it.each([
    [48000, 44100],
    [44100, 48000],
    [96000, 44100],
    [22050, 44100],
    [8000, 48000],
  ])('%i -> %i Hz keeps the exact length and a clean in-band tone', (from, to) => {
    const n = from * 2 + 123;
    const x = sine(n, from, 1000);
    const y = resampleAll(x, from, to);
    expect(y.length).toBe(Resampler.outputLength(n, from, to));
    let err = 0;
    let ref = 0;
    for (let i = 400; i < y.length - 400; i++) {
      const ideal = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / to);
      err += (y[i]! - ideal) ** 2;
      ref += ideal ** 2;
    }
    const snrDb = 10 * Math.log10(ref / err);
    expect(snrDb).toBeGreaterThan(70);
  });

  it('attenuates content above the new Nyquist instead of aliasing it', () => {
    const from = 48000;
    const to = 22050;
    const x = sine(from * 2, from, 15000, 0.8); // above 11025 Hz
    const y = resampleAll(x, from, to);
    let power = 0;
    for (let i = 500; i < y.length - 500; i++) power += y[i]! * y[i]!;
    const rmsOut = Math.sqrt(power / (y.length - 1000));
    expect(20 * Math.log10(rmsOut / 0.8)).toBeLessThan(-50);
  });

  it('is independent of block sizes', () => {
    const x = Float32Array.from({ length: 30000 }, (_, i) => Math.sin(i * 0.013) * 0.4 + Math.sin(i * 0.31) * 0.1);
    const a = chunked(x, 48000, 44100, [30000]);
    const b = chunked(x, 48000, 44100, [1, 17, 999, 4096, 3]);
    expect(b.length).toBe(a.length);
    for (let i = 0; i < a.length; i++) expect(b[i]).toBeCloseTo(a[i]!, 5);
  });

  it('is a pass-through at equal rates', () => {
    const x = sine(1000, 44100, 500);
    expect(resampleAll(x, 44100, 44100)).toEqual(x);
  });
});

describe('mixdown, clipping protection and 16-bit conversion', () => {
  it('averages channels so mixdown cannot clip', () => {
    const mono = downmixToMono([new Float32Array([1, -1, 0.5]), new Float32Array([1, -1, -0.5])]);
    expect(Array.from(mono)).toEqual([1, -1, 0]);
  });

  it('computes a gain that restores headroom only when needed', () => {
    expect(clipProtectionGain(0.8)).toBe(1);
    expect(clipProtectionGain(1.25)).toBeCloseTo(CLIP_CEILING / 1.25, 10);
  });

  it('plain conversion is bit transparent for 16-bit values and counts clipped samples', () => {
    const src = new Float32Array([0, 1 / 32768, -1 / 32768, 0.5, -1, 1.5, -2, Number.NaN]);
    const out = new Int16Array(src.length);
    const { clipped } = floatToPcm16([src], src.length, out, null);
    expect(Array.from(out)).toEqual([0, 1, -1, 16384, -32768, 32767, -32768, 0]);
    expect(clipped).toBe(2); // 1.5 and -2 (full-scale -1 is representable)
  });

  it('dither is deterministic and bounded to +-1 LSB around the ideal value', () => {
    const src = new Float32Array(2000).fill(0.25);
    const a = new Int16Array(2000);
    const b = new Int16Array(2000);
    floatToPcm16([src], 2000, a, new DitherRng());
    floatToPcm16([src], 2000, b, new DitherRng());
    expect(Array.from(a)).toEqual(Array.from(b));
    for (const v of a) expect(Math.abs(v - 8192)).toBeLessThanOrEqual(1);
    expect(new Set(a).size).toBeGreaterThan(1);
  });

  it('interleaves channels in frame order', () => {
    const out = new Int16Array(6);
    floatToPcm16([new Float32Array([0.5, 0.25, 0]), new Float32Array([-0.5, -0.25, 0])], 3, out, null);
    expect(Array.from(out)).toEqual([16384, -16384, 8192, -8192, 0, 0]);
  });
});

describe('WAV writer and parser', () => {
  it('header fields are exact and RIFF sizes are consistent', () => {
    const h = buildWavHeader(44100, 2, 1000);
    expect(h.length).toBe(WAV_HEADER_BYTES);
    const info = parseWav(new Uint8Array([...h, ...new Uint8Array(4000)]));
    expect(info).toMatchObject({ formatTag: 1, channels: 2, sampleRate: 44100, bitsPerSample: 16, frames: 1000, dataBytes: 4000 });
  });

  it('round-trips through the streaming writer and the validator', () => {
    const L = Float32Array.from({ length: 5000 }, (_, i) => Math.sin(i * 0.02) * 0.6);
    const R = Float32Array.from({ length: 5000 }, (_, i) => Math.cos(i * 0.017) * 0.3);
    const w = new WavWriter(48000, 2, 5000, { dither: false });
    const parts = [w.header(), w.write([L.subarray(0, 1234), R.subarray(0, 1234)], 1234), w.write([L.subarray(1234), R.subarray(1234)], 5000 - 1234)];
    const bytes = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
    let o = 0;
    for (const p of parts) {
      bytes.set(p, o);
      o += p.length;
    }
    expect(w.finish()).toEqual({ frames: 5000, clippedSamples: 0 });
    validateWrittenWav(bytes, { sampleRate: 48000, channels: 2, frames: 5000 });
    const back = decodeWav(bytes);
    expect(back.frames).toBe(5000);
    for (let i = 0; i < 5000; i += 97) {
      expect(back.channels[0]![i]).toBeCloseTo(L[i]!, 3);
      expect(back.channels[1]![i]).toBeCloseTo(R[i]!, 3);
    }
  });

  it('refuses to produce a header beyond the 4 GiB RIFF limit with a readable error', () => {
    expect(() => assertWavFits(Math.ceil(4_294_967_295 / 4) + 10, 2)).toThrow(CoreError);
    try {
      buildWavHeader(44100, 2, 2_000_000_000);
    } catch (e) {
      expect((e as CoreError).code).toBe('wav-too-large');
    }
  });

  it('detects a length mismatch between announced and written frames', () => {
    const w = new WavWriter(8000, 1, 100, { dither: false });
    w.write([new Float32Array(60)], 60);
    expect(() => w.finish()).toThrow(CoreError);
    expect(() => w.write([new Float32Array(60)], 60)).toThrow(CoreError);
  });

  it('rejects truncated or non-WAV input and tolerates streaming headers', () => {
    expect(() => parseWav(new Uint8Array(5))).toThrow(CoreError);
    expect(() => parseWav(new TextEncoder().encode('RIFX0000WAVEfmt '))).toThrow(CoreError);
    const h = buildWavHeader(8000, 1, 10);
    const bytes = new Uint8Array([...h, ...new Uint8Array(20)]);
    new DataView(bytes.buffer).setUint32(40, 0xffffffff, true); // unknown size, as streaming encoders write
    expect(parseWav(bytes).frames).toBe(10);
  });

  it('decodes 8/24/32-bit PCM and float WAV', () => {
    const make = (bits: number, tag: number, writer: (dv: DataView, o: number, v: number) => void, values: number[]) => {
      const bps = bits / 8;
      const data = new ArrayBuffer(values.length * bps);
      const dv = new DataView(data);
      values.forEach((v, i) => writer(dv, i * bps, v));
      const head = new ArrayBuffer(44);
      const h = new DataView(head);
      const ascii = (o: number, s: string) => [...s].forEach((c, i) => h.setUint8(o + i, c.charCodeAt(0)));
      ascii(0, 'RIFF');
      h.setUint32(4, 36 + data.byteLength, true);
      ascii(8, 'WAVE');
      ascii(12, 'fmt ');
      h.setUint32(16, 16, true);
      h.setUint16(20, tag, true);
      h.setUint16(22, 1, true);
      h.setUint32(24, 8000, true);
      h.setUint32(28, 8000 * bps, true);
      h.setUint16(32, bps, true);
      h.setUint16(34, bits, true);
      ascii(36, 'data');
      h.setUint32(40, data.byteLength, true);
      return new Uint8Array([...new Uint8Array(head), ...new Uint8Array(data)]);
    };
    const v = [0, 0.5, -0.5, -1];
    const u8 = decodeWav(make(8, 1, (dv, o, x) => dv.setUint8(o, Math.round(x * 127 + 128)), v));
    expect(u8.channels[0]![1]).toBeCloseTo(0.5, 1);
    const p24 = decodeWav(
      make(
        24,
        1,
        (dv, o, x) => {
          const n = Math.round(x * 8388607) & 0xffffff;
          dv.setUint8(o, n & 255);
          dv.setUint8(o + 1, (n >> 8) & 255);
          dv.setUint8(o + 2, (n >> 16) & 255);
        },
        v,
      ),
    );
    expect(p24.channels[0]![2]).toBeCloseTo(-0.5, 5);
    const p32 = decodeWav(make(32, 1, (dv, o, x) => dv.setInt32(o, Math.round(x * 2147483647), true), v));
    expect(p32.channels[0]![1]).toBeCloseTo(0.5, 6);
    const f32 = decodeWav(make(32, 3, (dv, o, x) => dv.setFloat32(o, x, true), v));
    expect(f32.isFloat).toBe(true);
    expect(f32.channels[0]![3]).toBe(-1);
  });
});

describe('export layout and streaming blocks', () => {
  const cfg = (patch: Partial<ExportConfig> = {}): ExportConfig => ({
    format: 'wav',
    sampleRate: 'source',
    channels: 'source',
    bitDepth: 16,
    bitrateKbps: 192,
    metadataPolicy: 'none',
    ...patch,
  });

  it('keeps source rate/channels by default and resamples only when asked', () => {
    expect(planExportLayout(44100, 2, 1000, cfg())).toMatchObject({ outSampleRate: 44100, outChannels: 2, outFrames: 1000, resample: false });
    expect(planExportLayout(44100, 2, 44100, cfg({ sampleRate: 48000, channels: 1 }))).toMatchObject({ outSampleRate: 48000, outChannels: 1, outFrames: 48000, resample: true });
  });

  it('moves MP3 rates outside MPEG-1 to the same rate family and says so', () => {
    expect(planExportLayout(96000, 2, 96000, cfg({ format: 'mp3' }))).toMatchObject({ outSampleRate: 48000, rateAdjustedForMp3: true });
    expect(planExportLayout(88200, 2, 88200, cfg({ format: 'mp3' }))).toMatchObject({ outSampleRate: 44100, rateAdjustedForMp3: true });
    expect(planExportLayout(22050, 2, 22050, cfg({ format: 'mp3' }))).toMatchObject({ outSampleRate: 44100, outFrames: 44100, rateAdjustedForMp3: true });
    expect(planExportLayout(8000, 1, 8000, cfg({ format: 'mp3' }))).toMatchObject({ outSampleRate: 48000, rateAdjustedForMp3: true });
    for (const rate of [32000, 44100, 48000]) expect(planExportLayout(rate, 2, 100, cfg({ format: 'mp3' })).rateAdjustedForMp3).toBe(false);
  });

  const collect = async (
    src: { sampleRate: number; channels: Float32Array[]; frames: number },
    plan: { timeMap: TimeMap; fadeFrames: number },
    layout: ReturnType<typeof planExportLayout>,
    gain = 1,
  ) => {
    const chans = Array.from({ length: layout.outChannels }, () => [] as number[]);
    for await (const b of iterateExportBlocks(src, plan, layout, { gain, blockFrames: 3333 })) {
      expect(b.channels.length).toBe(layout.outChannels);
      b.channels.forEach((c, i) => chans[i]!.push(...c));
    }
    return chans;
  };

  it('block totals add up exactly to the announced frames for every rate/channel combination', async () => {
    const n = 44100 * 3 + 17;
    const src = { sampleRate: 44100, channels: [sine(n, 44100, 300), sine(n, 44100, 500)], frames: n };
    const plan = {
      timeMap: TimeMap.fromRemoved(n, [
        { start: 20000, end: 60000 },
        { start: 100000, end: 101000 },
      ]),
      fadeFrames: 220,
    };
    for (const [rate, channels] of [
      ['source', 'source'],
      [48000, 'source'],
      [48000, 1],
      ['source', 1],
      [22050, 1],
    ] as const) {
      const layout = planExportLayout(44100, 2, plan.timeMap.resultFrames, cfg({ sampleRate: rate, channels }));
      const out = await collect(src, plan, layout);
      for (const c of out) expect(c.length, `${rate}/${channels}`).toBe(layout.outFrames);
    }
  });

  it('upmixes mono to stereo with independent identical channels and applies gain once', async () => {
    const n = 4000;
    const src = { sampleRate: 8000, channels: [sine(n, 8000, 200, 0.8)], frames: n };
    const plan = { timeMap: TimeMap.fromRemoved(n, []), fadeFrames: 0 };
    const layout = planExportLayout(8000, 1, n, cfg());
    expect(layout.outChannels).toBe(1);
    const out = await collect(src, plan, layout, 0.5);
    expect(out[0]![100]).toBeCloseTo(src.channels[0]![100]! * 0.5, 6);
  });

  it('measures a protective gain when resampling pushes a hot signal above full scale', async () => {
    const n = 48000;
    const square = Float32Array.from({ length: n }, (_, i) => (Math.floor(i / 24) % 2 === 0 ? 0.999 : -0.999));
    const src = { sampleRate: 48000, channels: [square], frames: n };
    const plan = { timeMap: TimeMap.fromRemoved(n, []), fadeFrames: 0 };
    const layout = planExportLayout(48000, 1, n, cfg({ sampleRate: 44100 }));
    const { gain, peak } = await measureExportGain(src, plan, layout);
    expect(peak).toBeGreaterThan(1);
    expect(gain).toBeLessThan(1);
    const noResample = await measureExportGain(src, plan, planExportLayout(48000, 1, n, cfg()));
    expect(noResample.gain).toBe(1);
  });
});
