import { open, type FileHandle } from 'node:fs/promises';
import { CoreError, assertWavDecodable, convertWavBlock, parseWav, type PcmSource, type WavInfo } from '../core/audio';
import { EngineError, toEngineError } from './errors';
import { assertMemory } from './memory';

const KIB = 1024;
const MIB = KIB * KIB;
const READ_BLOCK_BYTES = 4 * MIB;
/** Chunk headers (LIST, bext, iXML...) can precede the audio; read more of the start of the file until the `data` chunk shows up. */
const HEADER_READS = [64 * KIB, 1 * MIB, 16 * MIB, 64 * MIB];

export interface WavFileInfo extends WavInfo {
  fileSize: number;
  /**
   * Frames the header promises but the file does not contain: a copy or download that was cut off. 0 for a complete file, and
   * for streaming encoders that left the size unknown (0 or 0xFFFFFFFF), where the file length is all there is to go by.
   */
  missingFrames: number;
}

const UNKNOWN_SIZES = new Set([0, 0xffffffff]);

function missingFramesOf(head: Buffer, info: WavInfo, fileSize: number): number {
  if (info.dataOffset < 4 || info.dataOffset > head.length) return 0;
  const declared = head.readUInt32LE(info.dataOffset - 4);
  if (UNKNOWN_SIZES.has(declared)) return 0;
  const available = Math.max(0, fileSize - info.dataOffset);
  const blockAlign = (info.channels * info.bitsPerSample) / 8;
  return declared > available ? Math.floor((declared - available) / blockAlign) : 0;
}

/** What it takes to read a WAV natively: PCM or float, up to two channels (more would silently drop channels). */
export function nativeWavProblem(info: WavInfo): string | null {
  try {
    assertWavDecodable(info);
  } catch (error) {
    return error instanceof CoreError ? error.message : 'unsupported WAV layout';
  }
  if (info.channels > 2) return `${info.channels} channels: only mono and stereo are read natively`;
  return null;
}

/**
 * Reads only the start of the file. Returns `null` when the file is not RIFF/WAVE at all (the caller then tries ffmpeg), and
 * throws when it claims to be WAV but is damaged.
 */
export async function probeWavFile(path: string): Promise<WavFileInfo | null> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, 'r');
    const { size } = await handle.stat();
    const first = Buffer.alloc(Math.min(size, 12));
    const { bytesRead } = await handle.read(first, 0, first.length, 0);
    if (bytesRead < 12 || first.toString('latin1', 0, 4) !== 'RIFF' || first.toString('latin1', 8, 12) !== 'WAVE') return null;

    let lastError: unknown;
    for (const want of HEADER_READS) {
      const length = Math.min(size, want);
      const head = Buffer.alloc(length);
      const read = await handle.read(head, 0, length, 0);
      try {
        const info = parseWav(new Uint8Array(head.buffer, head.byteOffset, read.bytesRead), { totalSize: size });
        return { ...info, fileSize: size, missingFrames: missingFramesOf(head, info, size) };
      } catch (error) {
        lastError = error;
        // Only "the data chunk was not in what I read yet" is worth another, larger read.
        if (!(error instanceof CoreError) || error.code !== 'wav-no-data' || length >= size) break;
      }
    }
    throw lastError;
  } catch (error) {
    throw toEngineError(error, { path, access: 'read' });
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export interface ReadWavOptions {
  maxMemoryBytes: number;
  signal?: AbortSignal | undefined;
  onProgress?: ((fraction: number) => void) | undefined;
}

export interface LoadedWav extends PcmSource {
  bitsPerSample: number;
  isFloat: boolean;
}

/**
 * Decodes the audio of a WAV file into planar float, one 4 MB block at a time. The frame count comes from the header, so
 * the memory check happens before the arrays are allocated, and the raw bytes never exist twice.
 */
export async function readWavFile(path: string, info: WavFileInfo, options: ReadWavOptions): Promise<LoadedWav> {
  if (info.frames < 1) throw new EngineError('invalid-audio', 'The WAV file contains no audio samples.');
  assertMemory({ frames: info.frames, channels: info.channels, sampleRate: info.sampleRate }, options.maxMemoryBytes);

  let channels: Float32Array[];
  try {
    channels = Array.from({ length: info.channels }, () => new Float32Array(info.frames));
  } catch (error) {
    throw toEngineError(error, { path });
  }

  let handle: FileHandle | undefined;
  try {
    handle = await open(path, 'r');
    const frameBytes = (info.channels * info.bitsPerSample) / 8;
    const blockFrames = Math.max(1, Math.floor(READ_BLOCK_BYTES / frameBytes));
    const buffer = Buffer.allocUnsafeSlow(blockFrames * frameBytes);
    for (let done = 0; done < info.frames;) {
      options.signal?.throwIfAborted();
      const frames = Math.min(blockFrames, info.frames - done);
      const bytes = frames * frameBytes;
      const { bytesRead } = await handle.read(buffer, 0, bytes, info.dataOffset + done * frameBytes);
      if (bytesRead < bytes) {
        throw new EngineError('invalid-audio', 'The WAV file ended earlier than its header says (it may still be being written, or is damaged).');
      }
      convertWavBlock(new Uint8Array(buffer.buffer, buffer.byteOffset, bytes), info, frames, channels, done);
      done += frames;
      options.onProgress?.(done / info.frames);
    }
  } catch (error) {
    throw toEngineError(error, { path, access: 'read' });
  } finally {
    await handle?.close().catch(() => undefined);
  }
  return { sampleRate: info.sampleRate, channels, frames: info.frames, bitsPerSample: info.bitsPerSample, isFloat: info.formatTag === 3 };
}
