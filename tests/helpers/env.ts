import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, readFile, readdir, realpath, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, vi } from 'vitest';
import { findFfmpeg } from '@/engine/ffmpeg';

/** Whether the machine running the tests has ffmpeg; tests that need it are skipped (not failed) without it. */
export const ffmpegLookup = await findFfmpeg();
export const hasFfmpeg = ffmpegLookup.ok;

export interface TempDirs {
  /** A fresh folder (real path, so what the engine reports can be compared with what was passed in). */
  make(prefix?: string): Promise<string>;
  /**
   * A fresh folder that becomes this process's temporary directory until the end of the test. The engine puts its
   * intermediate files there, so "the folder is empty afterwards" proves nothing was left behind.
   */
  scratch(): Promise<string>;
}

/** Temporary folders, removed (and environment changes undone) after every test. */
export function useTempDirs(): TempDirs {
  const made: string[] = [];
  const make = async (prefix = 'msr-test-'): Promise<string> => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
    made.push(dir);
    return dir;
  };
  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });
  return {
    make,
    scratch: async () => {
      const dir = await make('msr-scratch-');
      for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, dir);
      return dir;
    },
  };
}

/** Everything in a folder, hidden files included (a leftover `.part` file would show up here). */
export async function listAll(dir: string): Promise<string[]> {
  return (await readdir(dir)).sort();
}

export async function sha256(path: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
}

/** Convert a file with the real ffmpeg (test fixtures: mp3, flac, m4a, ogg... made from our own synthetic WAVs). */
export async function transcode(input: string, output: string, extraArgs: string[] = []): Promise<void> {
  if (!ffmpegLookup.ok) throw new Error('ffmpeg is not available');
  await promisify(execFile)(ffmpegLookup.tools.ffmpeg, ['-nostdin', '-v', 'error', '-i', input, ...extraArgs, output]);
}

/** A stand-in executable (POSIX shell script) for tests that need a program to behave in a scripted way. */
export async function writeFakeTool(dir: string, name: string, script: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  await chmod(path, 0o755);
  return path;
}
