import { existsSync, statSync } from 'node:fs';
import { link, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EngineError } from '@/engine/errors';
import {
  assertAbsent,
  assertFreeSpace,
  cleanupTempSync,
  createWorkDir,
  defaultFormatFor,
  ensureParentFolder,
  expandPath,
  formatOfExtension,
  isSameFile,
  liveTempCount,
  partPathFor,
  publish,
  resolveOutput,
  resolveSidecar,
  statInput,
} from '@/engine/paths';
import { listAll, useTempDirs } from '../../helpers/env';

const tmp = useTempDirs();
const posix = process.platform !== 'win32';

async function failure(promise: Promise<unknown> | (() => unknown)): Promise<EngineError> {
  try {
    await (typeof promise === 'function' ? promise() : promise);
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    return error as EngineError;
  }
  throw new Error('expected a failure');
}

describe('expandPath', () => {
  it('resolves relative paths against the working directory and expands ~', () => {
    expect(expandPath('a/b.wav')).toBe(resolve('a/b.wav'));
    expect(expandPath('~')).toBe(homedir());
    expect(expandPath('~/audio/x.wav')).toBe(join(homedir(), 'audio', 'x.wav'));
    expect(expandPath('/abs/../abs/x.wav')).toBe(resolve('/abs/x.wav'));
  });

  it.each(['http://example.com/a.wav', 'https://example.com/a.wav', 'ftp://host/a.wav', 'file:///etc/passwd', 's3://bucket/key.wav', 'rtmp://x/y', 'HTTP://UPPER.example/a.wav'])(
    'refuses the URL %s and says nothing is downloaded',
    async (url) => {
      const error = await failure(() => expandPath(url, 'inputPath'));
      expect(error.code).toBe('invalid-argument');
      expect(error.message).toContain('inputPath must be a local file path, not a URL');
      expect(error.hint).toMatch(/never downloads anything/);
    },
  );

  it('does not mistake a Windows drive letter or an odd file name for a URL', () => {
    expect(() => expandPath('C:\\Users\\me\\a.wav')).not.toThrow();
    expect(() => expandPath('C:/Users/me/a.wav')).not.toThrow();
    expect(() => expandPath('my:file.wav')).not.toThrow();
  });

  it.each([[''], ['   '], [undefined], [null], [42], [{}]])('refuses %j', async (value) => {
    expect((await failure(() => expandPath(value, 'outputPath'))).message).toBe('outputPath must be a non-empty string.');
  });

  it('refuses a path with a NUL byte', async () => {
    expect((await failure(() => expandPath('a\0b.wav'))).message).toMatch(/invalid character/);
  });
});

describe('formats', () => {
  it('knows the four writable containers, case-insensitively', () => {
    expect(formatOfExtension('.WAV')).toBe('wav');
    expect(formatOfExtension('.mp3')).toBe('mp3');
    expect(formatOfExtension('.m4a')).toBe('m4a');
    expect(formatOfExtension('.flac')).toBe('flac');
    expect(formatOfExtension('.ogg')).toBeNull();
    expect(formatOfExtension('')).toBeNull();
  });
});

describe('statInput', () => {
  it('describes a regular file', async () => {
    const dir = await tmp.make();
    const path = join(dir, 'a.wav');
    await writeFile(path, 'RIFFxxxx');
    const file = await statInput(path);
    expect(file).toMatchObject({ requested: path, path, size: 8 });
    expect(typeof file.ino).toBe('bigint');
  });

  it.skipIf(!posix)('keeps the name that was asked for but works on the real file behind a symlink', async () => {
    const dir = await tmp.make();
    await writeFile(join(dir, 'real.wav'), 'RIFFxxxx');
    await symlink(join(dir, 'real.wav'), join(dir, 'alias.wav'));
    const file = await statInput(join(dir, 'alias.wav'));
    expect(file.requested).toBe(join(dir, 'alias.wav'));
    expect(file.path).toBe(join(dir, 'real.wav'));
  });

  it('reports a missing file, a folder and an empty file in plain words', async () => {
    const dir = await tmp.make();
    await writeFile(join(dir, 'empty.wav'), '');
    expect((await failure(statInput(join(dir, 'nope.wav')))).code).toBe('input-not-found');
    const folder = await failure(statInput(dir));
    expect(folder.code).toBe('input-not-a-file');
    expect(folder.hint).toMatch(/batch_remove_silence with inputDir/);
    const empty = await failure(statInput(join(dir, 'empty.wav')));
    expect(empty.code).toBe('input-empty');
  });

  it('refuses a URL before touching the file system', async () => {
    expect((await failure(statInput('https://example.com/a.wav'))).code).toBe('invalid-argument');
  });
});

describe('resolveOutput', () => {
  async function input(name: string) {
    const dir = await tmp.make();
    const path = join(dir, name);
    await writeFile(path, 'RIFFxxxx');
    return { dir, file: await statInput(path) };
  }

  it('defaults to "<name>.trimmed.<ext>" next to the input, in the input container when it can be written', async () => {
    const wav = await input('talk.wav');
    expect(await resolveOutput({ input: wav.file })).toEqual({ path: join(wav.dir, 'talk.trimmed.wav'), format: 'wav' });
    const mp3 = await input('Show Ep 4.mp3');
    expect(await resolveOutput({ input: mp3.file })).toEqual({ path: join(mp3.dir, 'Show Ep 4.trimmed.mp3'), format: 'mp3' });
  });

  it('falls back to WAV for containers it cannot write', async () => {
    const ogg = await input('talk.ogg');
    expect(defaultFormatFor(ogg.file)).toBe('wav');
    expect(await resolveOutput({ input: ogg.file })).toEqual({ path: join(ogg.dir, 'talk.trimmed.wav'), format: 'wav' });
    const video = await input('clip.mov');
    expect((await resolveOutput({ input: video.file })).format).toBe('wav');
  });

  it('puts results in outputDir and honours an explicit format for the default name', async () => {
    const source = await input('a.wav');
    const out = await tmp.make();
    expect(await resolveOutput({ input: source.file, outputDir: out, defaultFormat: 'flac' })).toEqual({ path: join(out, 'a.trimmed.flac'), format: 'flac' });
  });

  it('lets the extension of an explicit outputPath decide the format', async () => {
    const source = await input('a.wav');
    const out = join(source.dir, 'cleaned.M4A');
    expect(await resolveOutput({ input: source.file, outputPath: out })).toEqual({ path: out, format: 'm4a' });
  });

  it('refuses output extensions it cannot write, and says how to get that format', async () => {
    const source = await input('a.wav');
    for (const name of ['x.ogg', 'x.opus', 'x', 'x.txt']) {
      const error = await failure(resolveOutput({ input: source.file, outputPath: join(source.dir, name) }));
      expect(error.code).toBe('unsupported-format');
      expect(error.message).toContain('.wav, .mp3, .m4a, .flac');
    }
  });

  it('never writes onto the input itself', async () => {
    const source = await input('a.wav');
    const direct = await failure(resolveOutput({ input: source.file, outputPath: source.file.requested }));
    expect(direct.code).toBe('output-is-input');
    expect(direct.message).toMatch(/the original is never overwritten/);
    // The same file named through a detour.
    const detour = await failure(resolveOutput({ input: source.file, outputPath: join(source.dir, 'sub', '..', 'a.wav') }));
    expect(detour.code).toBe('output-is-input');
  });

  it.skipIf(!posix)('recognises the input behind a symlink or a hard link', async () => {
    const source = await input('a.wav');
    await symlink(source.file.path, join(source.dir, 'sym.wav'));
    await link(source.file.path, join(source.dir, 'hard.wav'));
    for (const name of ['sym.wav', 'hard.wav']) {
      expect((await failure(resolveOutput({ input: source.file, outputPath: join(source.dir, name) }))).code).toBe('output-is-input');
    }
  });

  it.skipIf(!posix)('recognises the input when it was named through a symlink', async () => {
    const source = await input('real.wav');
    await symlink(source.file.path, join(source.dir, 'alias.wav'));
    const viaAlias = await statInput(join(source.dir, 'alias.wav'));
    expect((await failure(resolveOutput({ input: viaAlias, outputPath: source.file.path }))).code).toBe('output-is-input');
    // And the default name is built from the name the caller used, next to it.
    expect((await resolveOutput({ input: viaAlias })).path).toBe(join(source.dir, 'alias.trimmed.wav'));
  });
});

describe('isSameFile', () => {
  it('is false for a different or missing path', async () => {
    const dir = await tmp.make();
    await writeFile(join(dir, 'a.wav'), 'RIFFxxxx');
    await writeFile(join(dir, 'b.wav'), 'RIFFxxxx');
    const file = await statInput(join(dir, 'a.wav'));
    expect(await isSameFile(join(dir, 'b.wav'), file)).toBe(false);
    expect(await isSameFile(join(dir, 'missing.wav'), file)).toBe(false);
    expect(await isSameFile(join(dir, 'a.wav'), file)).toBe(true);
  });
});

describe('resolveSidecar', () => {
  it('refuses the input file and the audio output as the list path', async () => {
    const dir = await tmp.make();
    await writeFile(join(dir, 'a.wav'), 'RIFFxxxx');
    const file = await statInput(join(dir, 'a.wav'));
    expect((await failure(resolveSidecar(join(dir, 'a.wav'), 'edlPath', file, []))).code).toBe('output-is-input');
    const clash = await failure(resolveSidecar(join(dir, 'out.wav'), 'edlPath', file, [join(dir, 'out.wav')]));
    expect(clash.code).toBe('invalid-argument');
    expect(clash.message).toMatch(/same file/);
    expect(await resolveSidecar(join(dir, 'cuts.json'), 'edlPath', file, [join(dir, 'out.wav')])).toBe(join(dir, 'cuts.json'));
  });
});

describe('assertAbsent', () => {
  it('passes for a new name and refuses an existing file, folder or dangling symlink', async () => {
    const dir = await tmp.make();
    await assertAbsent(join(dir, 'new.wav'));
    await writeFile(join(dir, 'there.wav'), 'x');
    const exists = await failure(assertAbsent(join(dir, 'there.wav')));
    expect(exists.code).toBe('output-exists');
    expect(exists.message).toMatch(/never overwritten/);
    await mkdir(join(dir, 'folder'));
    expect((await failure(assertAbsent(join(dir, 'folder')))).code).toBe('output-exists');
    if (posix) {
      // A symlink to nowhere still counts as taken: writing "through" it would put the file somewhere else entirely.
      await symlink(join(dir, 'nowhere', 'x.wav'), join(dir, 'dangling.wav'));
      expect((await failure(assertAbsent(join(dir, 'dangling.wav')))).code).toBe('output-exists');
    }
  });
});

describe('publish', () => {
  it('makes the finished file appear under its final name and leaves no part file', async () => {
    const dir = await tmp.make();
    const part = join(dir, '.out.wav.abc.part');
    await writeFile(part, 'DONE');
    await publish(part, join(dir, 'out.wav'), false);
    expect(await readFile(join(dir, 'out.wav'), 'utf8')).toBe('DONE');
    expect(await listAll(dir)).toEqual(['out.wav']);
  });

  it('refuses to replace an existing file, and leaves it untouched', async () => {
    const dir = await tmp.make();
    await writeFile(join(dir, 'out.wav'), 'PRECIOUS');
    const part = join(dir, '.out.wav.abc.part');
    await writeFile(part, 'NEW');
    const error = await failure(publish(part, join(dir, 'out.wav'), false));
    expect(error.code).toBe('output-exists');
    expect(await readFile(join(dir, 'out.wav'), 'utf8')).toBe('PRECIOUS');
  });

  it.skipIf(!posix)('does not write through a symlink that sits at the final name', async () => {
    const dir = await tmp.make();
    const elsewhere = await tmp.make();
    await symlink(join(elsewhere, 'victim.wav'), join(dir, 'out.wav'));
    const part = join(dir, '.out.wav.abc.part');
    await writeFile(part, 'NEW');
    expect((await failure(publish(part, join(dir, 'out.wav'), false))).code).toBe('output-exists');
    expect(existsSync(join(elsewhere, 'victim.wav'))).toBe(false);
  });

  it('replaces atomically when overwrite is on (the CLI --force), still never the input', async () => {
    const dir = await tmp.make();
    await writeFile(join(dir, 'out.wav'), 'OLD');
    const part = join(dir, '.out.wav.abc.part');
    await writeFile(part, 'NEW');
    await publish(part, join(dir, 'out.wav'), true);
    expect(await readFile(join(dir, 'out.wav'), 'utf8')).toBe('NEW');
    expect(await listAll(dir)).toEqual(['out.wav']);
  });

  it('reports a missing folder as unwritable', async () => {
    const dir = await tmp.make();
    const part = join(dir, '.x.part');
    await writeFile(part, 'x');
    expect((await failure(publish(part, join(dir, 'missing', 'out.wav'), false))).code).toBe('output-unwritable');
  });
});

describe('temporary files', () => {
  it('names the part file next to the final one, hidden, and removes it on release', async () => {
    const dir = await tmp.make();
    const before = liveTempCount();
    const part = partPathFor(join(dir, 'out.wav'));
    expect(part.path).toMatch(/\.out\.wav\.[0-9a-f]{12}\.part$/);
    expect(resolve(part.path, '..')).toBe(dir);
    expect(liveTempCount()).toBe(before + 1);
    await writeFile(part.path, 'x');
    await part.release();
    expect(existsSync(part.path)).toBe(false);
    expect(liveTempCount()).toBe(before);
    await part.release(); // releasing twice is harmless
  });

  it('gives every part file its own name, so two runs never share one', async () => {
    const dir = await tmp.make();
    const a = partPathFor(join(dir, 'out.wav'));
    const b = partPathFor(join(dir, 'out.wav'));
    expect(a.path).not.toBe(b.path);
    await a.release();
    await b.release();
  });

  it.skipIf(!posix)('creates a private work folder and removes it', async () => {
    const scratch = await tmp.scratch();
    const work = await createWorkDir();
    expect(work.dir.startsWith(scratch)).toBe(true);
    expect(statSync(work.dir).mode & 0o777).toBe(0o700);
    await writeFile(work.file('x.wav'), 'x');
    await work.dispose();
    expect(await listAll(scratch)).toEqual([]);
  });

  it('removes whatever is still registered when the process is about to exit', async () => {
    const dir = await tmp.make();
    const scratch = await tmp.scratch();
    const work = await createWorkDir();
    await writeFile(work.file('big.wav'), 'x');
    const part = partPathFor(join(dir, 'out.wav'));
    await writeFile(part.path, 'x');
    cleanupTempSync();
    expect(existsSync(work.dir)).toBe(false);
    expect(existsSync(part.path)).toBe(false);
    expect(liveTempCount()).toBe(0);
    expect(await listAll(scratch)).toEqual([]);
  });
});

describe('folders and disk space', () => {
  it('creates missing parent folders, nested', async () => {
    const dir = await tmp.make();
    await ensureParentFolder(join(dir, 'a', 'b', 'c', 'out.wav'));
    expect(statSync(join(dir, 'a', 'b', 'c')).isDirectory()).toBe(true);
  });

  it('refuses to start when the disk cannot hold the result, and passes when it can', async () => {
    const dir = await tmp.make();
    await assertFreeSpace(dir, 1024);
    const error = await failure(assertFreeSpace(dir, 1e18));
    expect(error.code).toBe('output-unwritable');
    expect(error.message).toMatch(/Not enough free disk space/);
  });
});
