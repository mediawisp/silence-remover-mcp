import { performance } from 'node:perf_hooks';
import { open, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  CoreError,
  TimeMap,
  WavWriter,
  assertWavFits,
  iterateExportBlocks,
  planExportLayout,
  validateWavHeader,
  WAV_HEADER_BYTES,
  type ExportConfig,
  type FrameRange,
  type PcmSource,
} from '../core/audio';
import type { ResolvedContext } from './context';
import { toEngineError } from './errors';
import { decodeTimeoutMs, encodeFromWav, ffmpegMissingError, findFfmpeg } from './ffmpeg';
import { assertFreeSpace, createWorkDir, ensureParentFolder, partPathFor, publish, type OutputFormat, type OutputTarget } from './paths';

const WAV_EXPORT: ExportConfig = { format: 'wav', sampleRate: 'source', channels: 'source', bitDepth: 16, bitrateKbps: 192, metadataPolicy: 'none' };

export const BITRATES = [128, 192, 256, 320] as const;
export const DEFAULT_BITRATE_KBPS = 192;

async function writeAll(handle: FileHandle, bytes: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
    offset += bytesWritten;
  }
}

export interface WavWriteResult {
  frames: number;
  bytes: number;
  clippedSamples: number;
}

/**
 * Renders the edited audio (kept ranges with fades at every junction) and streams it as a 16-bit WAV: one second of audio
 * at a time, so writing never needs more memory than a block. This is the web app's `runExport` for WAV, byte for byte.
 */
async function writeWavFile(
  path: string,
  source: PcmSource,
  removeRanges: readonly FrameRange[],
  fadeFrames: number,
  sourceIs16BitInteger: boolean,
  ctx: ResolvedContext,
): Promise<WavWriteResult> {
  const timeMap = TimeMap.fromRemoved(source.frames, removeRanges);
  if (timeMap.resultFrames === 0) throw new CoreError('empty-result', 'Everything was removed.');
  const plan = { timeMap, fadeFrames };
  const layout = planExportLayout(source.sampleRate, source.channels.length, timeMap.resultFrames, WAV_EXPORT);
  assertWavFits(layout.outFrames, layout.outChannels);
  // Dither is skipped only when 16-bit integer samples go back out untouched; everything else gets TPDF dither.
  const needsDither = !(sourceIs16BitInteger && !layout.resample && layout.outChannels === source.channels.length);
  const writer = new WavWriter(layout.outSampleRate, layout.outChannels, layout.outFrames, { dither: needsDither });

  const handle = await open(path, 'wx', 0o644);
  try {
    const header = writer.header();
    await writeAll(handle, header);
    let bytes = header.length;
    let produced = 0;
    for await (const block of iterateExportBlocks(source, plan, layout, { gain: 1, yieldToHost: ctx.yieldToHost })) {
      const chunk = writer.write(block.channels, block.frames);
      await writeAll(handle, chunk);
      bytes += chunk.length;
      produced += block.frames;
      ctx.report('writing', produced / layout.outFrames);
    }
    const { clippedSamples } = writer.finish();
    const written = (await handle.stat()).size;
    if (written !== bytes) throw new CoreError('wav-length-mismatch', `Wrote ${written} bytes, expected ${bytes}.`);
    validateWavHeader(header, written, { sampleRate: layout.outSampleRate, channels: layout.outChannels, frames: layout.outFrames });
    return { frames: layout.outFrames, bytes: written, clippedSamples };
  } finally {
    await handle.close();
  }
}

export interface AudioWriteOptions {
  target: OutputTarget;
  /** Replace an existing file (the CLI's `--force`). Never true through MCP. */
  overwrite: boolean;
  bitrateKbps: number;
  fadeFrames: number;
  sourceIs16BitInteger: boolean;
}

export interface AudioWriteResult {
  path: string;
  format: OutputFormat;
  bytes: number;
  clippedSamples: number;
  writeMs: number;
}

/** Fail fast, before decoding minutes of audio, when the requested output needs a program that is not there. */
export async function assertCanWrite(format: OutputFormat, ctx: ResolvedContext): Promise<void> {
  if (format === 'wav') return;
  const lookup = await findFfmpeg(ctx.env);
  if (!lookup.ok) throw ffmpegMissingError(lookup, `Writing .${format} files`);
}

/**
 * Writes the result next to its final name and only then makes it appear under that name, atomically and without replacing
 * anything (see `publish`). A cancelled or failed run leaves no partial file behind.
 */
export async function writeAudioOutput(source: PcmSource, removeRanges: readonly FrameRange[], options: AudioWriteOptions, ctx: ResolvedContext): Promise<AudioWriteResult> {
  const started = performance.now();
  const { target } = options;
  await ensureParentFolder(target.path);
  const part = partPathFor(target.path);
  try {
    let clippedSamples = 0;
    const resultFrames = source.frames - removeRanges.reduce((sum, range) => sum + (range.end - range.start), 0);
    const wavBytes = WAV_HEADER_BYTES + resultFrames * source.channels.length * 2;

    if (target.format === 'wav') {
      await assertFreeSpace(dirname(target.path), wavBytes);
      const written = await writeWavFile(part.path, source, removeRanges, options.fadeFrames, options.sourceIs16BitInteger, ctx);
      clippedSamples = written.clippedSamples;
    } else {
      const lookup = await findFfmpeg(ctx.env);
      if (!lookup.ok) throw ffmpegMissingError(lookup, `Writing .${target.format} files`);
      const work = await createWorkDir();
      try {
        await assertFreeSpace(work.dir, wavBytes);
        const wavPath = work.file('result.wav');
        const written = await writeWavFile(wavPath, source, removeRanges, options.fadeFrames, options.sourceIs16BitInteger, ctx);
        clippedSamples = written.clippedSamples;
        ctx.report('encoding', null, `Encoding ${target.format.toUpperCase()} with ffmpeg ${lookup.tools.version}`);
        const layout = planExportLayout(source.sampleRate, source.channels.length, Math.max(1, written.frames), {
          ...WAV_EXPORT,
          format: 'mp3',
          bitrateKbps: options.bitrateKbps as ExportConfig['bitrateKbps'],
        });
        await encodeFromWav(lookup.tools, wavPath, part.path, {
          format: target.format,
          bitrateKbps: options.bitrateKbps,
          sampleRate: layout.outSampleRate,
          timeoutMs: decodeTimeoutMs(written.frames / source.sampleRate),
          signal: ctx.signal,
        });
        ctx.report('encoding', 1);
      } finally {
        await work.dispose();
      }
    }

    const { size } = await stat(part.path);
    await publish(part.path, target.path, options.overwrite);
    return { path: target.path, format: target.format, bytes: size, clippedSamples, writeMs: performance.now() - started };
  } catch (error) {
    throw toEngineError(error, { path: target.path, access: 'write' });
  } finally {
    await part.release();
  }
}

/** Writes a small text file (an EDL) the same careful way: never partially visible, never replacing anything unless told to. */
export async function writeTextOutput(finalPath: string, content: string, overwrite: boolean): Promise<void> {
  await ensureParentFolder(finalPath);
  const part = partPathFor(finalPath);
  try {
    await writeFile(part.path, content, { flag: 'wx', mode: 0o644 });
    await publish(part.path, finalPath, overwrite);
  } catch (error) {
    throw toEngineError(error, { path: finalPath, access: 'write' });
  } finally {
    await part.release();
  }
}
