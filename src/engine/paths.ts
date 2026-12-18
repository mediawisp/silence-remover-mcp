import { randomBytes } from 'node:crypto';
import { rmSync, constants as fsConstants } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, realpath, rename, rm, stat, statfs, unlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, join, parse, resolve } from 'node:path';
import { EngineError, toEngineError } from './errors';

/** Output containers this package can write: WAV natively, the rest through the local ffmpeg. */
export const OUTPUT_EXTENSIONS = ['.wav', '.mp3', '.m4a', '.flac'] as const;
export type OutputExtension = (typeof OUTPUT_EXTENSIONS)[number];
export type OutputFormat = 'wav' | 'mp3' | 'm4a' | 'flac';

export const formatOfExtension = (extension: string): OutputFormat | null => {
  const ext = extension.toLowerCase();
  return (OUTPUT_EXTENSIONS as readonly string[]).includes(ext) ? (ext.slice(1) as OutputFormat) : null;
};

const SCHEME = /^[a-z][a-z0-9+.-]+:\/\//i;

/**
 * Turns what a caller typed into an absolute path. `~` is expanded because an agent has no shell to do it, and anything that
 * looks like a URL is refused: nothing in this package ever touches the network.
 */
export function expandPath(raw: unknown, label = 'path'): string {
  if (typeof raw !== 'string' || raw.trim() === '') throw new EngineError('invalid-argument', `${label} must be a non-empty string.`);
  if (raw.includes('\0')) throw new EngineError('invalid-argument', `${label} contains an invalid character.`);
  if (SCHEME.test(raw)) {
    throw new EngineError('invalid-argument', `${label} must be a local file path, not a URL ("${raw.slice(0, 60)}").`, {
      hint: 'This tool never downloads anything. Download the file yourself first and pass its local path.',
    });
  }
  const expanded = raw === '~' ? homedir() : /^~[\\/]/.test(raw) ? join(homedir(), raw.slice(2)) : raw;
  return resolve(expanded);
}

export interface InputFile {
  /** Absolute path as requested (symlinks kept): used to name outputs next to it. */
  requested: string;
  /** Canonical path (symlinks resolved): used to read the file and to recognise it again. */
  path: string;
  size: number;
  dev: bigint;
  ino: bigint;
}

export async function statInput(raw: unknown): Promise<InputFile> {
  const requested = expandPath(raw, 'inputPath');
  try {
    const path = await realpath(requested);
    const info = await stat(path, { bigint: true });
    if (!info.isFile()) {
      throw new EngineError('input-not-a-file', `"${requested}" is ${info.isDirectory() ? 'a folder' : 'not a regular file'}.`, {
        hint: info.isDirectory() ? 'Pass an audio file, or use batch_remove_silence with inputDir for a whole folder.' : undefined,
      });
    }
    if (info.size === 0n) throw new EngineError('input-empty', `"${requested}" is empty (0 bytes).`);
    return { requested, path, size: Number(info.size), dev: info.dev, ino: info.ino };
  } catch (error) {
    throw toEngineError(error, { path: requested, access: 'read' });
  }
}

const exists = async (path: string): Promise<boolean> => {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
};

/** True when `candidate` is the input file itself, by name or by identity (hard link, symlink, case-insensitive file system). */
export async function isSameFile(candidate: string, input: InputFile): Promise<boolean> {
  const resolved = resolve(candidate);
  if (resolved === input.requested || resolved === input.path) return true;
  try {
    const info = await stat(resolved, { bigint: true });
    return info.dev === input.dev && info.ino === input.ino;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    // Anything else (permissions, loops) is reported when the file is actually written.
    return false;
  }
}

export interface OutputTarget {
  path: string;
  format: OutputFormat;
}

export interface OutputRequest {
  input: InputFile;
  /** An explicit file path; its extension decides the format. */
  outputPath?: string | undefined;
  /** Folder for the default name (batch). */
  outputDir?: string | undefined;
  /** Format to use for the default name; the input's own container when it can be written, otherwise WAV. */
  defaultFormat?: OutputFormat | undefined;
}

/** The container to default to: the same as the input when this package can write it, else WAV. */
export function defaultFormatFor(input: InputFile): OutputFormat {
  return formatOfExtension(extname(input.requested)) ?? 'wav';
}

export async function resolveOutput(request: OutputRequest): Promise<OutputTarget> {
  const { input } = request;
  let target: OutputTarget;
  if (request.outputPath !== undefined) {
    const path = expandPath(request.outputPath, 'outputPath');
    const ext = extname(path);
    const format = formatOfExtension(ext);
    if (!format) {
      throw new EngineError('unsupported-format', `Cannot write "${ext || '(no extension)'}" files: outputPath must end in ${OUTPUT_EXTENSIONS.join(', ')}.`, {
        hint: 'WAV is written directly; .mp3, .m4a and .flac need ffmpeg to be installed.',
      });
    }
    target = { path, format };
  } else {
    const format = request.defaultFormat ?? defaultFormatFor(input);
    const folder = request.outputDir !== undefined ? expandPath(request.outputDir, 'outputDir') : dirname(input.requested);
    target = { path: join(folder, `${parse(input.requested).name}.trimmed.${format}`), format };
  }
  if (await isSameFile(target.path, input)) {
    throw new EngineError('output-is-input', `The output path "${target.path}" is the input file itself, and the original is never overwritten.`, {
      hint: 'Leave outputPath out to get "<name>.trimmed.<ext>" next to the input, or choose a different file name.',
    });
  }
  return target;
}

/** The sidecar edit decision list, validated the same way (it must not clobber the input or the audio output). */
export async function resolveSidecar(raw: unknown, label: string, input: InputFile, otherTargets: string[]): Promise<string> {
  const path = expandPath(raw, label);
  if (await isSameFile(path, input)) {
    throw new EngineError('output-is-input', `${label} "${path}" is the input file itself, and the original is never overwritten.`);
  }
  if (otherTargets.some((other) => resolve(other) === path)) {
    throw new EngineError('invalid-argument', `${label} and the audio output point at the same file "${path}".`);
  }
  return path;
}

/** Fails early (before minutes of work) when a result file already exists. */
export async function assertAbsent(path: string): Promise<void> {
  try {
    if (await exists(path)) {
      throw new EngineError('output-exists', `"${path}" already exists, and existing files are never overwritten.`, {
        hint: 'Choose another outputPath, or delete or rename the existing file first.',
      });
    }
  } catch (error) {
    throw toEngineError(error, { path, access: 'write' });
  }
}

export async function ensureParentFolder(path: string): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true });
  } catch (error) {
    throw toEngineError(error, { path: dirname(path), access: 'write' });
  }
}

/** Free space check with a margin; skipped silently on file systems that cannot report it. */
export async function assertFreeSpace(folder: string, neededBytes: number): Promise<void> {
  let free: number;
  try {
    const info = await statfs(folder);
    free = Number(info.bavail) * Number(info.bsize);
  } catch {
    return;
  }
  if (Number.isFinite(free) && free < neededBytes * 1.02 + 16 * 1024 * 1024) {
    throw new EngineError('output-unwritable', `Not enough free disk space in "${folder}": about ${Math.ceil(neededBytes / 1024 ** 2)} MB are needed.`, {
      hint: 'Free some space or choose another output location.',
    });
  }
}

/* ---------------------------------------------------------------------------------------------- */
/* Temporary files                                                                                 */
/* ---------------------------------------------------------------------------------------------- */

const liveTemps = new Set<string>();
let exitHookInstalled = false;

/** Last resort: files and folders still registered when the process exits (a signal, a crash) are removed synchronously. */
export function cleanupTempSync(): void {
  for (const path of liveTemps) {
    try {
      rmSync(path, { recursive: true, force: true });
    } catch {
      // Nothing more can be done at exit.
    }
  }
  liveTemps.clear();
}

function register(path: string): void {
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once('exit', cleanupTempSync);
  }
  liveTemps.add(path);
}

export function liveTempCount(): number {
  return liveTemps.size;
}

/** A private (mode 0700) folder for intermediate files; always remove it in a `finally`. */
export interface WorkDir {
  dir: string;
  file(name: string): string;
  dispose(): Promise<void>;
}

export async function createWorkDir(): Promise<WorkDir> {
  const dir = await mkdtemp(join(tmpdir(), 'mediawisp-silence-'));
  register(dir);
  return {
    dir,
    file: (name) => join(dir, name),
    dispose: async () => {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      liveTemps.delete(dir);
    },
  };
}

/** A hidden `.part` name next to the final file, so the final name only ever appears complete (same file system, atomic publish). */
export function partPathFor(finalPath: string): { path: string; release(): Promise<void> } {
  const path = join(dirname(finalPath), `.${basename(finalPath)}.${randomBytes(6).toString('hex')}.part`);
  register(path);
  return {
    path,
    release: async () => {
      await unlink(path).catch(() => undefined);
      liveTemps.delete(path);
    },
  };
}

const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK', 'ENOSYS']);

/**
 * Makes a finished `.part` file appear under its final name.
 *
 * Without `overwrite` this is a hard link, which the operating system refuses atomically when the name is taken, so two
 * processes can never overwrite each other and nothing is ever replaced. File systems without hard links fall back to an
 * exclusive copy. With `overwrite` (the CLI's `--force`) it is a rename, which replaces atomically.
 */
export async function publish(partPath: string, finalPath: string, overwrite: boolean): Promise<void> {
  try {
    if (overwrite) {
      await rename(partPath, finalPath);
      return;
    }
    try {
      await link(partPath, finalPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        throw new EngineError('output-exists', `"${finalPath}" already exists, and existing files are never overwritten.`, {
          hint: 'Choose another outputPath, or delete or rename the existing file first.',
        });
      }
      if (!code || !NO_HARD_LINKS.has(code)) throw error;
      await copyFile(partPath, finalPath, fsConstants.COPYFILE_EXCL);
    }
    await unlink(partPath);
  } catch (error) {
    throw toEngineError(error, { path: finalPath, access: 'write' });
  }
}
