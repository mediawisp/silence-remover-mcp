import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { EngineError, isAbortError } from './errors';

/**
 * The only place in this package that starts another program, and only ever ffmpeg / ffprobe:
 *
 *  - `execFile` with an argument array. There is no shell, so a file name can never become a command.
 *  - Absolute paths only (callers resolve them first), so a name can never be read as an option or as a protocol.
 *  - `-protocol_whitelist file`: ffmpeg may read local files and nothing else, so a playlist or a crafted container cannot make
 *    it open a network connection. That keeps the "no network" promise true even for this subprocess.
 *  - `-nostdin`, an explicit stream map, no metadata copied, a timeout and an abort signal on every call.
 *  - The container reported by ffprobe must be a known audio/video file type (see `ALLOWED_FORMATS`).
 */

export const FFMPEG_ENV = 'MEDIAWISP_FFMPEG';
export const FFPROBE_ENV = 'MEDIAWISP_FFPROBE';

const MIB = 1024 ** 2;

/** ffprobe `format_name` values (each is a comma separated list of aliases) of ordinary audio and video files. */
export const ALLOWED_FORMATS: ReadonlySet<string> = new Set([
  'wav',
  'w64',
  'aiff',
  'caf',
  'au',
  'mp3',
  'flac',
  'ogg',
  'matroska',
  'webm',
  'mov',
  'mp4',
  'm4a',
  '3gp',
  '3g2',
  'aac',
  'ac3',
  'eac3',
  'dts',
  'dtshd',
  'truehd',
  'mlp',
  'amr',
  'amrnb',
  'amrwb',
  'asf',
  'ape',
  'wv',
  'tta',
  'tak',
  'mpeg',
  'mpegts',
  'avi',
  'flv',
  'voc',
  'gsm',
  'dsf',
  'mpc',
  'mpc8',
]);

export interface FfmpegTools {
  ffmpeg: string;
  ffprobe: string;
  version: string;
}

export type FfmpegLookup = { ok: true; tools: FfmpegTools } | { ok: false; reason: 'not-found' | 'ffprobe-missing' | 'not-working'; detail: string; searched: string[] };

const exeName = (name: 'ffmpeg' | 'ffprobe'): string => (process.platform === 'win32' ? `${name}.exe` : name);

/** Folders to try after PATH: GUI apps (Claude Desktop, Cursor) often start with a PATH that lacks Homebrew, winget or scoop. */
function fallbackFolders(env: NodeJS.ProcessEnv): string[] {
  const home = homedir();
  if (process.platform === 'win32') {
    return [
      join(env.ProgramFiles ?? 'C:\\Program Files', 'ffmpeg', 'bin'),
      'C:\\ffmpeg\\bin',
      join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'Microsoft', 'WinGet', 'Links'),
      join(home, 'scoop', 'shims'),
      'C:\\ProgramData\\chocolatey\\bin',
    ];
  }
  return ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/snap/bin', '/home/linuxbrew/.linuxbrew/bin', join(home, '.local', 'bin'), join(home, 'bin')];
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return false;
    await access(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

interface Search {
  found: string | null;
  searched: string[];
}

async function findBinary(name: 'ffmpeg' | 'ffprobe', explicit: string | undefined, alongside: string | null, env: NodeJS.ProcessEnv): Promise<Search> {
  const searched: string[] = [];
  const candidates: string[] = [];
  if (explicit && explicit.trim() !== '') {
    const given = resolve(explicit.startsWith('~') ? join(homedir(), explicit.slice(1)) : explicit);
    // A folder means "the binaries are in here".
    const isFolder = await stat(given)
      .then((info) => info.isDirectory())
      .catch(() => false);
    candidates.push(isFolder ? join(given, exeName(name)) : given);
  } else {
    if (alongside) candidates.push(join(dirname(alongside), exeName(name)));
    const onPath = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
    for (const folder of [...onPath, ...fallbackFolders(env)]) candidates.push(join(folder, exeName(name)));
  }
  for (const candidate of new Set(candidates)) {
    searched.push(candidate);
    if (await isExecutableFile(candidate)) return { found: candidate, searched };
  }
  return { found: null, searched };
}

/** Environment for the child: no colour codes in messages and no log files, whatever the host process has set. */
function childEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, AV_LOG_FORCE_NOCOLOR: '1' };
  delete env.FFREPORT;
  return env;
}

interface RunOptions {
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  maxBuffer?: number;
}

interface RunResult {
  stdout: string;
  stderr: string;
}

class ToolFailure extends Error {
  constructor(
    message: string,
    readonly stderr: string,
    readonly timedOut: boolean,
    readonly missing: boolean,
  ) {
    super(message);
  }
}

function run(file: string, args: readonly string[], options: RunOptions): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    options.signal?.throwIfAborted();
    execFile(
      file,
      [...args],
      { encoding: 'utf8', timeout: Math.ceil(options.timeoutMs), maxBuffer: options.maxBuffer ?? 16 * MIB, windowsHide: true, signal: options.signal, env: childEnvironment() },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ stdout, stderr });
          return;
        }
        if (isAbortError(error)) {
          reject(error);
          return;
        }
        const failure = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
        reject(new ToolFailure(failure.message, stderr, failure.killed === true && failure.signal === 'SIGTERM', failure.code === 'ENOENT'));
      },
    );
  });
}

/** The last few lines of the tool's own error output, which is what explains a failure. */
const tail = (stderr: string, lines = 4): string =>
  stderr
    .split('\n')
    // Drop the "[mp3 @ 0x7f8a1c004a00]" component prefixes: they carry memory addresses and no information.
    .map((line) => line.replace(/\[[^\]@]+ @ 0x[0-9a-f]+\]\s*/gi, '').trim())
    .filter(Boolean)
    .slice(-lines)
    .join(' | ')
    .slice(0, 600);

let cached: FfmpegTools | null = null;

/** Where ffmpeg and ffprobe are, checked by actually running them. Success is remembered; "missing" is re-checked every time. */
export async function findFfmpeg(env: NodeJS.ProcessEnv = process.env): Promise<FfmpegLookup> {
  if (cached && env === process.env) return { ok: true, tools: cached };
  const ffmpegSearch = await findBinary('ffmpeg', env[FFMPEG_ENV], null, env);
  if (!ffmpegSearch.found) {
    return {
      ok: false,
      reason: 'not-found',
      detail: env[FFMPEG_ENV] ? `${FFMPEG_ENV} points to "${env[FFMPEG_ENV]}", which is not an executable file.` : 'ffmpeg is not on PATH.',
      searched: ffmpegSearch.searched,
    };
  }
  const probeSearch = await findBinary('ffprobe', env[FFPROBE_ENV], ffmpegSearch.found, env);
  if (!probeSearch.found) {
    return {
      ok: false,
      reason: 'ffprobe-missing',
      detail: `ffmpeg was found at ${ffmpegSearch.found}, but ffprobe (part of the same package) was not.`,
      searched: probeSearch.searched,
    };
  }
  // Actually run both, and insist they introduce themselves: an executable file is not necessarily ffmpeg.
  let ffmpegBanner = '';
  for (const [program, name] of [
    [ffmpegSearch.found, 'ffmpeg'],
    [probeSearch.found, 'ffprobe'],
  ] as const) {
    try {
      const { stdout } = await run(program, ['-hide_banner', '-version'], { timeoutMs: 15_000 });
      if (!new RegExp(`^${name} version `, 'i').test(stdout.trimStart())) {
        return { ok: false, reason: 'not-working', detail: `${program} is not ${name} (its version output does not say so).`, searched: [program] };
      }
      if (name === 'ffmpeg') ffmpegBanner = stdout;
    } catch (error) {
      if (isAbortError(error)) throw error;
      return {
        ok: false,
        reason: 'not-working',
        detail: `${program} did not run: ${error instanceof ToolFailure ? tail(error.stderr) || error.message : String(error)}`,
        searched: [program],
      };
    }
  }
  const tools: FfmpegTools = { ffmpeg: ffmpegSearch.found, ffprobe: probeSearch.found, version: /version\s+(\S+)/.exec(ffmpegBanner)?.[1] ?? 'unknown' };
  if (env === process.env) cached = tools;
  return { ok: true, tools };
}

/** Forget the remembered location (tests). */
export function resetFfmpegCache(): void {
  cached = null;
}

export const INSTALL_HINT =
  'Install ffmpeg (macOS: brew install ffmpeg; Debian/Ubuntu: sudo apt install ffmpeg; Windows: winget install Gyan.FFmpeg), ' +
  `or set ${FFMPEG_ENV} to the full path of the ffmpeg binary if it is installed somewhere this process does not look.`;

/** The error for a task that cannot work without ffmpeg, with every way out spelled out. */
export function ffmpegMissingError(lookup: Extract<FfmpegLookup, { ok: false }>, task: string): EngineError {
  return new EngineError('ffmpeg-missing', `${task} needs ffmpeg, which is not available: ${lookup.detail}`, {
    hint: `${INSTALL_HINT} Or convert the file to a 16/24-bit WAV yourself, or use https://mediawisp.com/ in a browser (no install, handles WAV, MP3, M4A, FLAC, OGG and Opus).`,
  });
}

/* ---------------------------------------------------------------------------------------------- */
/* Probing                                                                                         */
/* ---------------------------------------------------------------------------------------------- */

export interface MediaProbe {
  formatNames: string[];
  durationSeconds: number | null;
  hasVideo: boolean;
  audio: { codec: string; sampleRate: number; channels: number; durationSeconds: number | null };
}

interface ProbeJson {
  format?: { format_name?: string; duration?: string };
  streams?: { codec_type?: string; codec_name?: string; sample_rate?: string; channels?: number; duration?: string }[];
}

const positive = (value: string | number | undefined): number | null => {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null;
};

export async function probeMedia(tools: FfmpegTools, path: string, signal?: AbortSignal): Promise<MediaProbe> {
  let json: ProbeJson;
  try {
    const { stdout } = await run(
      tools.ffprobe,
      ['-v', 'error', '-hide_banner', '-protocol_whitelist', 'file', '-print_format', 'json', '-show_format', '-show_streams', '-i', path],
      {
        timeoutMs: 60_000,
        signal,
      },
    );
    json = JSON.parse(stdout) as ProbeJson;
  } catch (error) {
    if (isAbortError(error)) throw error;
    if (error instanceof ToolFailure) {
      throw new EngineError('invalid-audio', `ffprobe could not read this file: ${tail(error.stderr) || error.message}`, {
        hint: 'The file may be damaged, empty, or not audio or video at all.',
      });
    }
    throw new EngineError('invalid-audio', 'ffprobe produced no usable answer for this file.', { cause: error });
  }

  const formatNames = (json.format?.format_name ?? '').split(',').filter(Boolean);
  if (formatNames.length === 0 || !formatNames.some((name) => ALLOWED_FORMATS.has(name))) {
    throw new EngineError('unsupported-format', `The file type "${formatNames.join(',') || 'unknown'}" is not a supported audio or video file.`, {
      hint: 'Supported containers include WAV, MP3, M4A/MP4/MOV, FLAC, OGG/Opus, WebM/MKV, AAC, AIFF, CAF and WMA. Playlists and network streams are never opened.',
    });
  }
  const streams = json.streams ?? [];
  const audio = streams.find((stream) => stream.codec_type === 'audio');
  if (!audio) throw new EngineError('invalid-audio', 'This file has no audio stream.', { hint: 'For a video, the audio track must be present.' });
  const sampleRate = positive(audio.sample_rate);
  const channels = positive(audio.channels);
  if (!sampleRate || !channels) throw new EngineError('invalid-audio', 'ffprobe could not determine the sample rate or channel count of the audio.');
  return {
    formatNames,
    durationSeconds: positive(json.format?.duration),
    hasVideo: streams.some((stream) => stream.codec_type === 'video'),
    audio: { codec: audio.codec_name ?? 'unknown', sampleRate, channels, durationSeconds: positive(audio.duration) },
  };
}

/* ---------------------------------------------------------------------------------------------- */
/* Decoding and encoding                                                                           */
/* ---------------------------------------------------------------------------------------------- */

function failureToError(error: unknown, what: string): EngineError {
  if (error instanceof EngineError) return error;
  if (error instanceof ToolFailure) {
    if (error.timedOut) return new EngineError('ffmpeg-failed', `ffmpeg timed out while ${what}.`, { hint: 'The file may be damaged or extremely long; try splitting it.' });
    if (error.missing) return new EngineError('ffmpeg-missing', 'ffmpeg disappeared while it was being used.', { hint: INSTALL_HINT });
    const detail = tail(error.stderr);
    const hint = /Unknown encoder 'libmp3lame'|Encoder libmp3lame not found/i.test(detail)
      ? 'This ffmpeg has no MP3 encoder (libmp3lame). Choose a .m4a, .flac or .wav output instead.'
      : /Unknown encoder 'aac'|Encoder aac not found/i.test(detail)
        ? 'This ffmpeg has no AAC encoder. Choose a .mp3, .flac or .wav output instead.'
        : undefined;
    return new EngineError('ffmpeg-failed', `ffmpeg failed while ${what}${detail ? `: ${detail}` : '.'}`, hint ? { hint, cause: error } : { cause: error });
  }
  return error as EngineError;
}

const COMMON = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file'];

/** Generous but finite: ffmpeg decodes at hundreds of times real time, so this only ever fires on a hang. */
export const decodeTimeoutMs = (durationSeconds: number | null): number => Math.ceil(10 * 60_000 + Math.min(6 * 3600_000, (durationSeconds ?? 0) * 250));

export interface DecodeOptions {
  /** Mix more than two channels down to stereo with ffmpeg's own (standard) matrix. */
  downmixToStereo: boolean;
  /** Stop writing at this many bytes, so an unexpectedly long file cannot fill the disk. */
  maxBytes: number;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
}

/**
 * Decode the first audio stream to a float WAV at its own sample rate. ffmpeg carries on past damaged frames, so whatever it
 * complained about (at the "error" log level) is returned for the caller to pass on as a warning.
 */
export async function decodeToWav(tools: FfmpegTools, input: string, output: string, options: DecodeOptions): Promise<string | null> {
  const args = [
    ...COMMON,
    '-i',
    input,
    '-map',
    '0:a:0',
    '-vn',
    '-sn',
    '-dn',
    '-map_metadata',
    '-1',
    '-c:a',
    'pcm_f32le',
    ...(options.downmixToStereo ? ['-ac', '2'] : []),
    '-fs',
    String(Math.floor(options.maxBytes)),
    '-f',
    'wav',
    output,
  ];
  try {
    const { stderr } = await run(tools.ffmpeg, args, { timeoutMs: options.timeoutMs, signal: options.signal });
    return tail(stderr) || null;
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw failureToError(error, 'decoding the audio');
  }
}

export interface EncodeOptions {
  format: 'mp3' | 'm4a' | 'flac';
  bitrateKbps: number;
  /** MP3 only: a rate the encoder supports. */
  sampleRate: number;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
}

/** Encode our 16-bit WAV into the container the caller asked for. `output` must not exist yet: ffmpeg is never told to overwrite. */
export async function encodeFromWav(tools: FfmpegTools, wavInput: string, output: string, options: EncodeOptions): Promise<void> {
  const codec =
    options.format === 'mp3'
      ? ['-c:a', 'libmp3lame', '-b:a', `${options.bitrateKbps}k`, '-ar', String(options.sampleRate), '-f', 'mp3']
      : options.format === 'm4a'
        ? ['-c:a', 'aac', '-b:a', `${options.bitrateKbps}k`, '-f', 'ipod']
        : ['-c:a', 'flac', '-sample_fmt', 's16', '-f', 'flac'];
  const args = [...COMMON, '-i', wavInput, '-vn', '-map_metadata', '-1', '-fflags', '+bitexact', '-flags:a', '+bitexact', ...codec, output];
  try {
    await run(tools.ffmpeg, args, { timeoutMs: options.timeoutMs, signal: options.signal });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw failureToError(error, `encoding ${options.format.toUpperCase()}`);
  }
}
