import { writeFile } from 'node:fs/promises';
import type { PcmSource } from '@/core/audio';

/** Builds WAV files in every flavour the reader has to cope with. Test-only: the product code never needs to write these. */
export interface WavSpec {
  /** Bits per sample; default 16. With `float`, 32 or 64. */
  bits?: 8 | 16 | 24 | 32 | 64;
  float?: boolean;
  /** WAVE_FORMAT_EXTENSIBLE (what most tools write for 24-bit and multichannel files). */
  extensible?: boolean;
  /** Streaming encoders cannot know the length up front and leave the sizes at 0xFFFFFFFF. */
  unknownSizes?: boolean;
  /** Size of a LIST/INFO-like chunk written before the audio (bext, iXML and friends are often huge). */
  paddingChunkBytes?: number;
}

const ascii = (text: string): number[] => [...text].map((c) => c.charCodeAt(0));

function sampleBytes(frames: number, channels: Float32Array[], bits: number, float: boolean): Uint8Array {
  const bytesPer = bits / 8;
  const out = new Uint8Array(frames * channels.length * bytesPer);
  const view = new DataView(out.buffer);
  let at = 0;
  for (let i = 0; i < frames; i += 1) {
    for (const channel of channels) {
      const x = Math.max(-1, Math.min(1, channel[i]!));
      if (float) {
        if (bits === 32) view.setFloat32(at, x, true);
        else view.setFloat64(at, x, true);
      } else if (bits === 8) {
        view.setUint8(at, Math.max(0, Math.min(255, Math.round(x * 128) + 128)));
      } else if (bits === 16) {
        view.setInt16(at, Math.max(-32768, Math.min(32767, Math.round(x * 32768))), true);
      } else if (bits === 24) {
        const v = Math.max(-8388608, Math.min(8388607, Math.round(x * 8388608)));
        view.setUint8(at, v & 0xff);
        view.setUint8(at + 1, (v >> 8) & 0xff);
        view.setUint8(at + 2, (v >> 16) & 0xff);
      } else {
        view.setInt32(at, Math.max(-2147483648, Math.min(2147483647, Math.round(x * 2147483648))), true);
      }
      at += bytesPer;
    }
  }
  return out;
}

export function encodeWav(source: PcmSource, spec: WavSpec = {}): Uint8Array {
  const float = spec.float === true;
  const bits = spec.bits ?? (float ? 32 : 16);
  const channelCount = source.channels.length;
  const blockAlign = (channelCount * bits) / 8;
  const data = sampleBytes(source.frames, source.channels, bits, float);

  const fmt: number[] = [];
  const u16 = (v: number) => fmt.push(v & 0xff, (v >> 8) & 0xff);
  const u32 = (v: number) => fmt.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff);
  u16(spec.extensible ? 0xfffe : float ? 3 : 1);
  u16(channelCount);
  u32(source.sampleRate);
  u32(source.sampleRate * blockAlign);
  u16(blockAlign);
  u16(bits);
  if (spec.extensible) {
    u16(22);
    u16(bits);
    u32(channelCount === 1 ? 4 : 3);
    // KSDATAFORMAT_SUBTYPE_PCM / _IEEE_FLOAT
    fmt.push(float ? 3 : 1, 0, 0, 0, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71);
  }

  const chunk = (id: string, body: Uint8Array | number[]): Uint8Array => {
    const bytes = body instanceof Uint8Array ? body : Uint8Array.from(body);
    const padded = bytes.length % 2 === 1 ? bytes.length + 1 : bytes.length;
    const out = new Uint8Array(8 + padded);
    out.set(ascii(id), 0);
    new DataView(out.buffer).setUint32(4, bytes.length, true);
    out.set(bytes, 8);
    return out;
  };

  const parts: Uint8Array[] = [Uint8Array.from(ascii('WAVE')), chunk('fmt ', fmt)];
  if (spec.paddingChunkBytes) parts.push(chunk('LIST', new Uint8Array(spec.paddingChunkBytes)));
  const dataChunk = chunk('data', data);
  if (spec.unknownSizes) new DataView(dataChunk.buffer).setUint32(4, 0xffffffff, true);
  parts.push(dataChunk);

  const bodyLength = parts.reduce((sum, part) => sum + part.length, 0);
  const file = new Uint8Array(8 + bodyLength);
  file.set(ascii('RIFF'), 0);
  new DataView(file.buffer).setUint32(4, spec.unknownSizes ? 0xffffffff : bodyLength, true);
  let at = 8;
  for (const part of parts) {
    file.set(part, at);
    at += part.length;
  }
  return file;
}

export async function writeWav(path: string, source: PcmSource, spec: WavSpec = {}): Promise<string> {
  await writeFile(path, encodeWav(source, spec));
  return path;
}
