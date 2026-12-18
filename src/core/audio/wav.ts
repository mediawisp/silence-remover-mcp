import { floatToPcm16, DitherRng } from './pcm';
import { CoreError, type PcmSource } from './types';

/** RIFF/WAVE PCM 16-bit writer and a strict parser used both for validation and for native WAV input. */

export const WAV_HEADER_BYTES = 44;
const MAX_RIFF = 0xffffffff;

export function wavDataBytes(frames: number, channels: number, bytesPerSample = 2): number {
  return frames * channels * bytesPerSample;
}

/** Throws a readable error instead of silently writing a corrupt header past the 4 GiB RIFF limit. */
export function assertWavFits(frames: number, channels: number): void {
  if (36 + wavDataBytes(frames, channels) > MAX_RIFF) {
    throw new CoreError('wav-too-large', 'A WAV file cannot be larger than 4 GB. Export as MP3 or split the audio.');
  }
}

export function buildWavHeader(sampleRate: number, channels: number, frames: number): Uint8Array {
  assertWavFits(frames, channels);
  const dataBytes = wavDataBytes(frames, channels);
  const buf = new ArrayBuffer(WAV_HEADER_BYTES);
  const dv = new DataView(buf);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) dv.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, 'RIFF');
  dv.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, channels, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * channels * 2, true);
  dv.setUint16(32, channels * 2, true);
  dv.setUint16(34, 16, true);
  writeAscii(36, 'data');
  dv.setUint32(40, dataBytes, true);
  return new Uint8Array(buf);
}

export interface WavWriterOptions {
  /** Apply TPDF dither (recommended unless the source is already 16-bit PCM). */
  dither: boolean;
}

/** Produces the header once and then PCM chunks; the total frame count must be known up front. */
export class WavWriter {
  readonly channels: number;
  readonly sampleRate: number;
  readonly totalFrames: number;
  private written = 0;
  private clippedTotal = 0;
  private readonly rng: DitherRng | null;

  constructor(sampleRate: number, channels: number, totalFrames: number, options: WavWriterOptions) {
    this.sampleRate = sampleRate;
    this.channels = channels;
    this.totalFrames = totalFrames;
    this.rng = options.dither ? new DitherRng() : null;
  }

  header(): Uint8Array {
    return buildWavHeader(this.sampleRate, this.channels, this.totalFrames);
  }

  /** Convert one block of planar float audio to interleaved little-endian 16-bit bytes. */
  write(block: readonly Float32Array[], frames: number): Uint8Array {
    if (this.written + frames > this.totalFrames) throw new CoreError('wav-overflow', 'More audio was produced than the WAV header announced.');
    const samples = new Int16Array(frames * this.channels);
    const { clipped } = floatToPcm16(block, frames, samples, this.rng);
    this.clippedTotal += clipped;
    this.written += frames;
    return new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  }

  finish(): { frames: number; clippedSamples: number } {
    if (this.written !== this.totalFrames) {
      throw new CoreError('wav-length-mismatch', `Expected ${this.totalFrames} frames but wrote ${this.written}.`);
    }
    return { frames: this.written, clippedSamples: this.clippedTotal };
  }
}

export interface WavInfo {
  formatTag: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  dataOffset: number;
  dataBytes: number;
  frames: number;
}

export interface ParseWavOptions {
  /**
   * Real size of the file when `bytes` is only its beginning (streaming decode reads a header
   * block first). Without it the chunk sizes are checked against `bytes.length`.
   */
  totalSize?: number;
}

/** Strict RIFF/WAVE parser. Throws CoreError on any inconsistency. Supports PCM and IEEE float. */
export function parseWav(bytes: Uint8Array, options: ParseWavOptions = {}): WavInfo {
  const totalSize = options.totalSize ?? bytes.length;
  if (bytes.length < 12) throw new CoreError('wav-truncated', 'The file is too short to be a WAV file.');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o: number) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new CoreError('wav-not-riff', 'Not a RIFF/WAVE file.');
  let offset = 12;
  let fmt: Omit<WavInfo, 'dataOffset' | 'dataBytes' | 'frames'> | null = null;
  while (offset + 8 <= bytes.length) {
    const id = tag(offset);
    const size = dv.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > bytes.length) throw new CoreError('wav-bad-fmt', 'The fmt chunk is damaged.');
      let formatTag = dv.getUint16(body, true);
      const channels = dv.getUint16(body + 2, true);
      const sampleRate = dv.getUint32(body + 4, true);
      const byteRate = dv.getUint32(body + 8, true);
      const blockAlign = dv.getUint16(body + 12, true);
      const bitsPerSample = dv.getUint16(body + 14, true);
      if (formatTag === 0xfffe && size >= 40) formatTag = dv.getUint16(body + 24, true);
      if (channels < 1 || sampleRate < 1 || bitsPerSample < 8) throw new CoreError('wav-bad-fmt', 'The fmt chunk has invalid values.');
      if (blockAlign !== (channels * bitsPerSample) / 8 || byteRate !== sampleRate * blockAlign) {
        throw new CoreError('wav-bad-fmt', 'Block alignment or byte rate does not match the format.');
      }
      fmt = { formatTag, channels, sampleRate, bitsPerSample };
    } else if (id === 'data') {
      if (!fmt) throw new CoreError('wav-no-fmt', 'The data chunk comes before the fmt chunk.');
      // Streaming encoders may leave the size as 0 or 0xFFFFFFFF; trust the file length in that case.
      let dataBytes = size;
      const available = totalSize - body;
      if (dataBytes === 0xffffffff || dataBytes === 0 || dataBytes > available) dataBytes = available;
      const frameBytes = (fmt.channels * fmt.bitsPerSample) / 8;
      dataBytes -= dataBytes % frameBytes;
      return { ...fmt, dataOffset: body, dataBytes, frames: dataBytes / frameBytes };
    }
    offset = body + size + (size % 2);
  }
  throw new CoreError('wav-no-data', 'No audio data chunk was found.');
}

/** Verify the RIFF size fields of a file we wrote ourselves match its real length. */
export function validateWrittenWav(bytes: Uint8Array, expected: { sampleRate: number; channels: number; frames: number }): WavInfo {
  const info = parseWav(bytes);
  validateWavHeader(bytes.subarray(0, WAV_HEADER_BYTES), bytes.length, expected);
  return info;
}

/**
 * Same checks from just the 44-byte header and the final byte length, so a multi-gigabyte file
 * that exists only as a list of chunks can be verified without concatenating it.
 */
export function validateWavHeader(header: Uint8Array, totalBytes: number, expected: { sampleRate: number; channels: number; frames: number }): void {
  if (header.length < WAV_HEADER_BYTES) throw new CoreError('wav-truncated', 'The WAV header is incomplete.');
  const dv = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const tag = (o: number) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE' || tag(12) !== 'fmt ' || tag(36) !== 'data') throw new CoreError('wav-not-riff', 'Not a canonical RIFF/WAVE header.');
  if (dv.getUint32(4, true) !== totalBytes - 8) throw new CoreError('wav-riff-size', 'RIFF size field does not match the file length.');
  if (dv.getUint16(20, true) !== 1 || dv.getUint16(34, true) !== 16) throw new CoreError('wav-format', 'Expected 16-bit PCM.');
  const channels = dv.getUint16(22, true);
  const sampleRate = dv.getUint32(24, true);
  if (sampleRate !== expected.sampleRate || channels !== expected.channels) throw new CoreError('wav-format', 'Sample rate or channel count differs from the request.');
  if (dv.getUint32(28, true) !== sampleRate * channels * 2 || dv.getUint16(32, true) !== channels * 2) throw new CoreError('wav-bad-fmt', 'Block alignment or byte rate is wrong.');
  const dataBytes = dv.getUint32(40, true);
  if (dataBytes !== totalBytes - WAV_HEADER_BYTES) throw new CoreError('wav-data-size', 'The data chunk size does not match the file length.');
  const frames = dataBytes / (channels * 2);
  if (frames !== expected.frames) throw new CoreError('wav-length-mismatch', `Expected ${expected.frames} frames, file has ${frames}.`);
}

/** Throws unless the decoder below can read this layout. */
export function assertWavDecodable(info: WavInfo): void {
  const isFloat = info.formatTag === 3;
  if (info.formatTag !== 1 && info.formatTag !== 3) throw new CoreError('wav-unsupported-format', `WAV format tag ${info.formatTag} is not PCM.`);
  const ok = isFloat ? info.bitsPerSample === 32 || info.bitsPerSample === 64 : [8, 16, 24, 32].includes(info.bitsPerSample);
  if (!ok) throw new CoreError('wav-unsupported-depth', `${info.bitsPerSample}-bit ${isFloat ? 'float ' : ''}WAV is not supported.`);
}

/**
 * Convert `frames` interleaved sample frames of PCM/float WAV data (starting at the first byte of
 * `data`) into planar float and write them to `out[c][outOffset ...]`. Used by the whole-file decoder
 * and by the streaming decoder, which feeds it one block at a time.
 */
export function convertWavBlock(data: Uint8Array, info: Pick<WavInfo, 'formatTag' | 'channels' | 'bitsPerSample'>, frames: number, out: Float32Array[], outOffset: number): void {
  const { channels, bitsPerSample } = info;
  const isFloat = info.formatTag === 3;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const bps = bitsPerSample / 8;
  for (let c = 0; c < channels; c++) {
    const target = out[c]!;
    let o = c * bps;
    const stride = channels * bps;
    if (isFloat) {
      if (bitsPerSample === 64) for (let i = 0; i < frames; i++, o += stride) target[outOffset + i] = dv.getFloat64(o, true);
      else for (let i = 0; i < frames; i++, o += stride) target[outOffset + i] = dv.getFloat32(o, true);
    } else if (bitsPerSample === 8) {
      for (let i = 0; i < frames; i++, o += stride) target[outOffset + i] = (dv.getUint8(o) - 128) / 128;
    } else if (bitsPerSample === 16) {
      for (let i = 0; i < frames; i++, o += stride) target[outOffset + i] = dv.getInt16(o, true) / 32768;
    } else if (bitsPerSample === 24) {
      for (let i = 0; i < frames; i++, o += stride) {
        const raw = dv.getUint8(o) | (dv.getUint8(o + 1) << 8) | (dv.getUint8(o + 2) << 16);
        target[outOffset + i] = ((raw << 8) >> 8) / 8388608;
      }
    } else {
      for (let i = 0; i < frames; i++, o += stride) target[outOffset + i] = dv.getInt32(o, true) / 2147483648;
    }
  }
}

/** Decode PCM 8/16/24/32-bit and float WAV to planar float. Returns also whether the source was 16-bit PCM. */
export function decodeWav(bytes: Uint8Array): PcmSource & { bitsPerSample: number; isFloat: boolean } {
  const info = parseWav(bytes);
  assertWavDecodable(info);
  const out = Array.from({ length: info.channels }, () => new Float32Array(info.frames));
  convertWavBlock(bytes.subarray(info.dataOffset, info.dataOffset + info.dataBytes), info, info.frames, out, 0);
  return { sampleRate: info.sampleRate, channels: out, frames: info.frames, bitsPerSample: info.bitsPerSample, isFloat: info.formatTag === 3 };
}
