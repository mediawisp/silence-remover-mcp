import { truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PcmSource } from '@/core/audio';
import { EngineError } from '@/engine/errors';
import { nativeWavProblem, probeWavFile, readWavFile } from '@/engine/wav-file';
import { useTempDirs } from '../../helpers/env';
import { dbToAmp } from '../../helpers/signals';
import { encodeWav, writeWav, type WavSpec } from '../../helpers/wavfile';

const tmp = useTempDirs();
const GIB = 1024 ** 3;

/** One second of a sine at a given level, mono or stereo (the right channel is the left one at half level). */
function clip(sampleRate: number, channels: 1 | 2, seconds = 1): PcmSource {
  const frames = Math.round(sampleRate * seconds);
  const left = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) left[i] = dbToAmp(-12) * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
  return channels === 1 ? { sampleRate, channels: [left], frames } : { sampleRate, channels: [left, left.map((x) => x / 2)], frames };
}

async function failure(promise: Promise<unknown>): Promise<EngineError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    return error as EngineError;
  }
  throw new Error('expected a failure');
}

const maxDifference = (a: Float32Array, b: Float32Array): number => {
  let worst = 0;
  for (let i = 0; i < a.length; i += 1) worst = Math.max(worst, Math.abs(a[i]! - b[i]!));
  return worst;
};

describe('probeWavFile + readWavFile', () => {
  const flavours: { name: string; spec: WavSpec; tolerance: number; bits: number; float: boolean }[] = [
    { name: '8-bit unsigned', spec: { bits: 8 }, tolerance: 1 / 120, bits: 8, float: false },
    { name: '16-bit', spec: { bits: 16 }, tolerance: 1 / 32000, bits: 16, float: false },
    { name: '24-bit', spec: { bits: 24 }, tolerance: 1 / 8_000_000, bits: 24, float: false },
    { name: '32-bit integer', spec: { bits: 32 }, tolerance: 1e-6, bits: 32, float: false },
    { name: '32-bit float', spec: { bits: 32, float: true }, tolerance: 0, bits: 32, float: true },
    { name: '64-bit float', spec: { bits: 64, float: true }, tolerance: 1e-7, bits: 64, float: true },
    { name: '24-bit WAVE_FORMAT_EXTENSIBLE', spec: { bits: 24, extensible: true }, tolerance: 1 / 8_000_000, bits: 24, float: false },
    { name: '32-bit float WAVE_FORMAT_EXTENSIBLE', spec: { bits: 32, float: true, extensible: true }, tolerance: 0, bits: 32, float: true },
  ];

  for (const channels of [1, 2] as const) {
    it.each(flavours)(`reads $name, ${channels === 1 ? 'mono' : 'stereo'}, and gives back the samples`, async ({ spec, tolerance, bits, float }) => {
      const dir = await tmp.make();
      const source = clip(22050, channels);
      const path = await writeWav(join(dir, 'a.wav'), source, spec);

      const info = await probeWavFile(path);
      expect(info).not.toBeNull();
      expect(info).toMatchObject({ sampleRate: 22050, channels, frames: source.frames, bitsPerSample: bits });
      expect(nativeWavProblem(info!)).toBeNull();

      const progress: number[] = [];
      const wav = await readWavFile(path, info!, { maxMemoryBytes: 1 * GIB, onProgress: (fraction) => progress.push(fraction) });
      expect(wav).toMatchObject({ sampleRate: 22050, frames: source.frames, bitsPerSample: bits, isFloat: float });
      expect(wav.channels).toHaveLength(channels);
      for (let c = 0; c < channels; c += 1) expect(maxDifference(wav.channels[c]!, source.channels[c]!)).toBeLessThanOrEqual(tolerance);
      expect(progress.at(-1)).toBe(1);
      expect([...progress].sort((a, b) => a - b)).toEqual(progress);
    });
  }

  it('returns null for anything that is not RIFF/WAVE, so the caller can try ffmpeg', async () => {
    const dir = await tmp.make();
    await writeFile(join(dir, 'a.mp3'), Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00 and some more bytes'));
    await writeFile(join(dir, 'tiny.wav'), 'RIFF');
    await writeFile(join(dir, 'text.wav'), 'this is not audio at all, just words');
    for (const name of ['a.mp3', 'tiny.wav', 'text.wav']) expect(await probeWavFile(join(dir, name))).toBeNull();
  });

  it('trusts the file length when a streaming encoder left the sizes unknown (0xFFFFFFFF)', async () => {
    const dir = await tmp.make();
    const source = clip(16000, 1, 2);
    const path = await writeWav(join(dir, 'stream.wav'), source, { unknownSizes: true });
    const info = await probeWavFile(path);
    expect(info?.frames).toBe(source.frames);
    const wav = await readWavFile(path, info!, { maxMemoryBytes: 1 * GIB });
    expect(maxDifference(wav.channels[0]!, source.channels[0]!)).toBeLessThan(1 / 32000);
  });

  it('finds the audio behind a large metadata chunk (bext, iXML, LIST can be megabytes)', async () => {
    const dir = await tmp.make();
    const source = clip(16000, 1, 1);
    for (const padding of [100, 70_000, 3 * 1024 * 1024]) {
      const path = await writeWav(join(dir, `pad-${padding}.wav`), source, { paddingChunkBytes: padding });
      const info = await probeWavFile(path);
      expect(info?.frames).toBe(source.frames);
      expect(info!.dataOffset).toBeGreaterThan(padding);
    }
  });

  it('reads what is there when the file is shorter than its header claims (a recording cut off)', async () => {
    const dir = await tmp.make();
    const source = clip(16000, 1, 2);
    const path = await writeWav(join(dir, 'cut.wav'), source);
    await truncate(path, 44 + 16000 * 2); // one second of the two
    const info = await probeWavFile(path);
    expect(info?.frames).toBe(16000);
    expect(info?.missingFrames).toBe(16000); // the other second the header promised
    const wav = await readWavFile(path, info!, { maxMemoryBytes: 1 * GIB });
    expect(wav.frames).toBe(16000);
  });

  it('knows a complete file, and a streamed one with unknown sizes, is not cut off', async () => {
    const dir = await tmp.make();
    const source = clip(16000, 2, 2);
    expect((await probeWavFile(await writeWav(join(dir, 'whole.wav'), source)))?.missingFrames).toBe(0);
    expect((await probeWavFile(await writeWav(join(dir, 'stream.wav'), source, { unknownSizes: true })))?.missingFrames).toBe(0);
    expect((await probeWavFile(await writeWav(join(dir, 'padded.wav'), source, { paddingChunkBytes: 5000 })))?.missingFrames).toBe(0);
  });

  it("refuses a file that claims to be WAV but has no audio, with the core's explanation", async () => {
    const dir = await tmp.make();
    const header = encodeWav({ sampleRate: 16000, channels: [new Float32Array(0)], frames: 0 });
    await writeFile(join(dir, 'empty-data.wav'), header);
    const noData = Buffer.from(header).subarray(0, 12 + 8 + 16); // RIFF/WAVE/fmt only
    await writeFile(join(dir, 'no-data.wav'), noData);

    const emptyInfo = await probeWavFile(join(dir, 'empty-data.wav'));
    expect(emptyInfo?.frames).toBe(0);
    expect((await failure(readWavFile(join(dir, 'empty-data.wav'), emptyInfo!, { maxMemoryBytes: 1 * GIB }))).message).toBe('The WAV file contains no audio samples.');
    expect((await failure(probeWavFile(join(dir, 'no-data.wav')))).code).toBe('invalid-audio');
  });

  it('notices when the file shrank between probing and reading', async () => {
    const dir = await tmp.make();
    const path = await writeWav(join(dir, 'a.wav'), clip(16000, 1, 2));
    const info = await probeWavFile(path);
    await truncate(path, 44 + 1000);
    const error = await failure(readWavFile(path, info!, { maxMemoryBytes: 1 * GIB }));
    expect(error.code).toBe('invalid-audio');
    expect(error.message).toMatch(/ended earlier than its header says/);
  });

  it('refuses before allocating when the audio would not fit the memory limit', async () => {
    const dir = await tmp.make();
    const path = await writeWav(join(dir, 'a.wav'), clip(48000, 2, 30));
    const info = await probeWavFile(path);
    const error = await failure(readWavFile(path, info!, { maxMemoryBytes: 8 * 1024 * 1024 }));
    expect(error.code).toBe('too-large');
    expect(error.hint).toMatch(/segment/);
  });

  it('stops at the next block when cancelled, with the "cancelled" code', async () => {
    const dir = await tmp.make();
    const path = await writeWav(join(dir, 'a.wav'), clip(48000, 2, 60));
    const info = await probeWavFile(path);
    const controller = new AbortController();
    let blocks = 0;
    const error = await failure(
      readWavFile(path, info!, {
        maxMemoryBytes: 1 * GIB,
        signal: controller.signal,
        onProgress: () => {
          blocks += 1;
          if (blocks === 2) controller.abort();
        },
      }),
    );
    expect(error.code).toBe('cancelled');
    expect(blocks).toBe(2);
  });
});

describe('nativeWavProblem', () => {
  it('sends layouts it would otherwise get wrong to ffmpeg: more than two channels, A-law, ADPCM', async () => {
    const dir = await tmp.make();
    const six: PcmSource = { sampleRate: 16000, channels: Array.from({ length: 6 }, () => new Float32Array(1600)), frames: 1600 };
    const six51 = await writeWav(join(dir, 'six.wav'), six, { bits: 24 });
    const info = await probeWavFile(six51);
    expect(nativeWavProblem(info!)).toMatch(/6 channels/);

    // An 8-bit WAV with its format tag changed to 6 (A-law): the header still parses, but it is not PCM.
    const alaw = Buffer.from(encodeWav(clip(8000, 1), { bits: 8 }));
    alaw.writeUInt16LE(6, 20);
    await writeFile(join(dir, 'alaw.wav'), alaw);
    const alawInfo = await probeWavFile(join(dir, 'alaw.wav'));
    expect(nativeWavProblem(alawInfo!)).toBe('WAV format tag 6 is not PCM.');
  });
});
