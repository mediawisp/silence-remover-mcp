import { stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { PcmSource } from '../core/audio';
import type { ResolvedContext } from './context';
import { EngineError, toEngineError } from './errors';
import { decodeTimeoutMs, decodeToWav, ffmpegMissingError, findFfmpeg, probeMedia } from './ffmpeg';
import { BASE_BYTES, PCM_PEAK_FACTOR, assertMemory } from './memory';
import { assertFreeSpace, createWorkDir, type InputFile } from './paths';
import { formatSeconds } from './result';
import { nativeWavProblem, probeWavFile, readWavFile, type LoadedWav } from './wav-file';

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
/** A RIFF file cannot hold more than 4 GiB; ffmpeg's temporary WAV is bound by that too. */
const WAV_LIMIT = 4 * GIB - MIB;
const WAV_HEADER = 44;

export interface AudioInfo {
  /** Absolute path as requested. */
  path: string;
  /** `wav`, or the container ffprobe reported (`mp3`, `mov`, `ogg`, `flac`, ...). */
  container: string;
  decoder: 'native' | 'ffmpeg';
  codec: string;
  sampleRate: number;
  /** Channels held in memory (more than two are mixed down to stereo by ffmpeg). */
  channels: number;
  /** Channels in the file. */
  sourceChannels: number;
  frames: number;
  durationSeconds: number;
  fileSizeBytes: number;
}

export interface LoadedAudio {
  source: PcmSource;
  /** True for 16-bit integer PCM: untouched samples are then written back bit for bit, without dither. */
  sourceIs16BitInteger: boolean;
  info: AudioInfo;
  decodeMs: number;
  /** Things the decoder reported but recovered from (a damaged file). */
  warnings: string[];
}

/**
 * ffprobe names a family (`mov,mp4,m4a,3gp,3g2,mj2` for every MP4-like file). The member that matches the file's own extension is
 * the most useful name for a reader; otherwise the first one is.
 */
export function containerName(formatNames: readonly string[], path: string): string {
  const extension = extname(path).slice(1).toLowerCase();
  return formatNames.find((name) => name === extension) ?? formatNames[0] ?? 'unknown';
}

const truncationWarning = (frames: number, missingFrames: number, sampleRate: number): string =>
  `The WAV header promises ${formatSeconds((frames + missingFrames) / sampleRate)} of audio but the file only holds ${formatSeconds(frames / sampleRate)}: it looks cut off (an unfinished copy or download?), so only what is there is processed.`;

const codecOfWav = (wav: LoadedWav): string => (wav.isFloat ? `pcm_f${wav.bitsPerSample}le` : wav.bitsPerSample === 8 ? 'pcm_u8' : `pcm_s${wav.bitsPerSample}le`);

/**
 * Opens an audio file as planar float PCM. A PCM WAV is read directly (no other program involved). Everything else, and WAV
 * flavours this package does not read itself (A-law, ADPCM, more than two channels), goes through the local ffmpeg into a
 * temporary WAV in a private folder, which is read the same way and deleted before this function returns.
 */
export async function loadAudio(file: InputFile, ctx: ResolvedContext): Promise<LoadedAudio> {
  const started = performance.now();
  const wavInfo = await probeWavFile(file.path);
  let why: string;

  if (wavInfo) {
    const problem = nativeWavProblem(wavInfo);
    if (problem === null) {
      const wav = await readWavFile(file.path, wavInfo, {
        maxMemoryBytes: ctx.maxMemoryBytes,
        signal: ctx.signal,
        onProgress: (fraction) => ctx.report('reading', fraction),
      });
      return {
        source: { sampleRate: wav.sampleRate, channels: wav.channels, frames: wav.frames },
        sourceIs16BitInteger: !wav.isFloat && wav.bitsPerSample === 16,
        info: {
          path: file.requested,
          container: 'wav',
          decoder: 'native',
          codec: codecOfWav(wav),
          sampleRate: wav.sampleRate,
          channels: wav.channels.length,
          sourceChannels: wav.channels.length,
          frames: wav.frames,
          durationSeconds: wav.frames / wav.sampleRate,
          fileSizeBytes: file.size,
        },
        decodeMs: performance.now() - started,
        warnings: wav.frames > 0 && wavInfo.missingFrames > 0 ? [truncationWarning(wav.frames, wavInfo.missingFrames, wav.sampleRate)] : [],
      };
    }
    why = `Reading this WAV file (${problem})`;
  } else {
    why = 'Reading files other than PCM WAV';
  }

  return loadThroughFfmpeg(file, ctx, why, started);
}

async function loadThroughFfmpeg(file: InputFile, ctx: ResolvedContext, why: string, started: number): Promise<LoadedAudio> {
  const lookup = await findFfmpeg(ctx.env);
  if (!lookup.ok) throw ffmpegMissingError(lookup, why);
  const { tools } = lookup;

  ctx.report('decoding', null, 'Inspecting the file with ffprobe');
  const probe = await probeMedia(tools, file.path, ctx.signal);
  const downmix = probe.audio.channels > 2;
  const channels = downmix ? 2 : probe.audio.channels;
  const duration = probe.audio.durationSeconds ?? probe.durationSeconds;

  // The temporary float WAV is `frames x channels x 4` bytes: it is bound by the RIFF limit on disk and by the memory limit afterwards.
  const budgetBytes = Math.max(0, Math.floor(((ctx.maxMemoryBytes - BASE_BYTES) / PCM_PEAK_FACTOR) * 0.999));
  let maxBytes = Math.min(WAV_LIMIT, budgetBytes + WAV_HEADER);
  if (duration !== null) {
    const frames = Math.ceil(duration * probe.audio.sampleRate);
    assertMemory({ frames, channels, sampleRate: probe.audio.sampleRate }, ctx.maxMemoryBytes);
    const wavBytes = WAV_HEADER + frames * channels * 4;
    if (wavBytes > WAV_LIMIT) {
      throw new EngineError('too-large', `Decoded, this recording would be ${(wavBytes / GIB).toFixed(1)} GB, more than the 4 GB a WAV file can hold.`, {
        hint: 'Split it into shorter parts first, for example: ffmpeg -i input -f segment -segment_time 7200 -c copy part%03d.ext',
      });
    }
    // Variable bit rate durations are estimates: allow some slack, never more than the limits above.
    maxBytes = Math.min(maxBytes, Math.ceil(wavBytes * 1.25) + MIB);
  }

  const work = await createWorkDir();
  try {
    await assertFreeSpace(work.dir, maxBytes);
    const wavPath = work.file('decoded.wav');
    ctx.report('decoding', null, `Decoding ${probe.audio.codec} with ffmpeg ${tools.version}`);
    const decoderComplaint = await decodeToWav(tools, file.path, wavPath, { downmixToStereo: downmix, maxBytes, timeoutMs: decodeTimeoutMs(duration), signal: ctx.signal });

    const written = (await stat(wavPath)).size;
    if (written >= maxBytes) {
      throw new EngineError('too-large', 'This recording is longer than the memory limit allows once decoded.', {
        hint: 'Split it into shorter parts first, or raise MEDIAWISP_MAX_MEMORY_MB if this machine has the memory.',
      });
    }
    const wavInfo = await probeWavFile(wavPath);
    if (!wavInfo) throw new EngineError('internal', 'ffmpeg did not produce a WAV file.');
    const wav = await readWavFile(wavPath, wavInfo, { maxMemoryBytes: ctx.maxMemoryBytes, signal: ctx.signal, onProgress: (fraction) => ctx.report('reading', fraction) });
    const container = containerName(probe.formatNames, file.requested);
    return {
      source: { sampleRate: wav.sampleRate, channels: wav.channels, frames: wav.frames },
      // Decoded from a compressed or arbitrary source: the dither rule must treat it as a float signal.
      sourceIs16BitInteger: false,
      info: {
        path: file.requested,
        container,
        decoder: 'ffmpeg',
        codec: probe.audio.codec,
        sampleRate: wav.sampleRate,
        channels: wav.channels.length,
        sourceChannels: probe.audio.channels,
        frames: wav.frames,
        durationSeconds: wav.frames / wav.sampleRate,
        fileSizeBytes: file.size,
      },
      decodeMs: performance.now() - started,
      warnings: decoderComplaint ? [`ffmpeg reported problems while decoding, so the file may be damaged and only part of it may have been read: ${decoderComplaint}`] : [],
    };
  } catch (error) {
    throw toEngineError(error, { path: file.requested, access: 'read' });
  } finally {
    await work.dispose();
  }
}
