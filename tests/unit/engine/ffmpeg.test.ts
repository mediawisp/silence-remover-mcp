import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EngineError } from '@/engine/errors';
import { FFMPEG_ENV, FFPROBE_ENV, decodeTimeoutMs, findFfmpeg } from '@/engine/ffmpeg';
import { analyzeFile, removeSilenceFile } from '@/engine/jobs';
import { ffmpegLookup, hasFfmpeg, listAll, transcode, useTempDirs, writeFakeTool } from '../../helpers/env';
import { buildMono } from '../../helpers/signals';
import { writeWav } from '../../helpers/wavfile';

const tmp = useTempDirs();
const posix = process.platform !== 'win32';

const talk = () =>
  buildMono(16000, [
    { kind: 'tone', seconds: 1 },
    { kind: 'silence', seconds: 1.5 },
    { kind: 'tone', seconds: 1 },
  ]);

async function failure(promise: Promise<unknown>): Promise<EngineError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    return error as EngineError;
  }
  throw new Error('expected a failure');
}

describe('decodeTimeoutMs', () => {
  it('is always a whole number of milliseconds (execFile rejects fractions), whatever the duration', () => {
    for (const seconds of [null, 0, 0.001, 1, 2411.2748, 3595.172245, 59.99999, 1e6]) {
      const ms = decodeTimeoutMs(seconds);
      expect(Number.isInteger(ms)).toBe(true);
      expect(ms).toBeGreaterThanOrEqual(10 * 60_000);
      expect(ms).toBeLessThanOrEqual(10 * 60_000 + 6 * 3600_000);
    }
  });

  it('grows with the duration, up to a cap', () => {
    expect(decodeTimeoutMs(3600)).toBeGreaterThan(decodeTimeoutMs(60));
    expect(decodeTimeoutMs(1e7)).toBe(decodeTimeoutMs(1e8));
  });
});

describe.skipIf(!posix)('finding ffmpeg', () => {
  it('reports a path that does not exist, naming the setting that pointed there', async () => {
    const dir = await tmp.make();
    const lookup = await findFfmpeg({ ...process.env, [FFMPEG_ENV]: join(dir, 'nope') });
    expect(lookup).toMatchObject({ ok: false, reason: 'not-found' });
    expect(lookup.ok ? '' : lookup.detail).toContain(FFMPEG_ENV);
  });

  it('does not accept just any executable: it has to introduce itself as ffmpeg', async () => {
    const dir = await tmp.make();
    await writeFakeTool(dir, 'ffmpeg', 'echo "hello"');
    await writeFakeTool(dir, 'ffprobe', 'echo "hello"');
    const lookup = await findFfmpeg({ ...process.env, [FFMPEG_ENV]: dir });
    expect(lookup).toMatchObject({ ok: false, reason: 'not-working' });
    expect(lookup.ok ? '' : lookup.detail).toMatch(/is not ffmpeg/);

    await writeFakeTool(dir, 'ffmpeg', 'echo "ffmpeg version 9.9-fake Copyright"');
    const probeLie = await findFfmpeg({ ...process.env, [FFMPEG_ENV]: dir });
    expect(probeLie.ok ? '' : probeLie.detail).toMatch(/is not ffprobe/);
  });

  it('accepts a folder or a file path, and finds ffprobe next to ffmpeg', async () => {
    const dir = await tmp.make();
    await writeFakeTool(dir, 'ffmpeg', 'echo "ffmpeg version 9.9-fake Copyright"');
    await writeFakeTool(dir, 'ffprobe', 'echo "ffprobe version 9.9-fake Copyright"');
    for (const setting of [dir, join(dir, 'ffmpeg')]) {
      const lookup = await findFfmpeg({ ...process.env, [FFMPEG_ENV]: setting });
      expect(lookup.ok).toBe(true);
      if (lookup.ok) {
        expect(lookup.tools).toEqual({ ffmpeg: join(dir, 'ffmpeg'), ffprobe: join(dir, 'ffprobe'), version: '9.9-fake' });
      }
    }
  });

  it('notices a missing ffprobe and says that ffmpeg alone is not enough', async () => {
    const dir = await tmp.make();
    await writeFakeTool(dir, 'ffmpeg', 'echo "ffmpeg version 9.9-fake Copyright"');
    const lookup = await findFfmpeg({ PATH: '', [FFMPEG_ENV]: join(dir, 'ffmpeg'), [FFPROBE_ENV]: join(dir, 'nowhere') });
    expect(lookup).toMatchObject({ ok: false, reason: 'ffprobe-missing' });
  });

  it('reports a program that cannot run', async () => {
    const dir = await tmp.make();
    await writeFakeTool(dir, 'ffmpeg', 'echo "dynamic linker problem" >&2; exit 127');
    await writeFakeTool(dir, 'ffprobe', 'echo "ffprobe version 9.9-fake"');
    const lookup = await findFfmpeg({ ...process.env, [FFMPEG_ENV]: dir });
    expect(lookup).toMatchObject({ ok: false, reason: 'not-working' });
    expect(lookup.ok ? '' : lookup.detail).toContain('dynamic linker problem');
  });
});

describe.skipIf(!posix || !hasFfmpeg)('how ffmpeg is started', () => {
  /** A stand-in that records every argument it is given and then runs the real tool. */
  async function recorder(dir: string): Promise<{ env: NodeJS.ProcessEnv; calls(): Promise<{ tool: string; args: string[] }[]> }> {
    const real = ffmpegLookup.ok ? ffmpegLookup.tools : null;
    const log = join(dir, 'calls.log');
    await writeFile(log, '');
    const bin = join(dir, 'bin');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(bin));
    for (const [name, target] of [
      ['ffmpeg', real!.ffmpeg],
      ['ffprobe', real!.ffprobe],
    ] as const) {
      await writeFakeTool(bin, name, `{ echo "TOOL $(basename "$0")"; for a in "$@"; do echo "ARG $a"; done; echo "END"; } >> '${log}'\nexec '${target}' "$@"`);
    }
    return {
      env: { ...process.env, [FFMPEG_ENV]: bin },
      calls: async () => {
        const entries: { tool: string; args: string[] }[] = [];
        let current: { tool: string; args: string[] } | null = null;
        for (const line of (await readFile(log, 'utf8')).split('\n')) {
          if (line.startsWith('TOOL ')) current = { tool: line.slice(5), args: [] };
          else if (line.startsWith('ARG ') && current) current.args.push(line.slice(4));
          else if (line === 'END' && current) {
            entries.push(current);
            current = null;
          }
        }
        return entries.filter((entry) => !entry.args.includes('-version'));
      },
    };
  }

  it('uses fixed, safe arguments for probing, decoding and encoding, and never a shell', async () => {
    const dir = await tmp.make();
    const wav = await writeWav(join(dir, 'in.wav'), talk());
    const mp3 = join(dir, 'in.mp3');
    await transcode(wav, mp3);
    const { env, calls } = await recorder(await tmp.make());

    const out = join(dir, 'out.mp3');
    await removeSilenceFile({ inputPath: mp3, outputPath: out }, { env });
    expect(existsSync(out)).toBe(true);

    const made = await calls();
    expect(made.map((call) => call.tool)).toEqual(['ffprobe', 'ffmpeg', 'ffmpeg']);
    const [probe, decode, encode] = made as [(typeof made)[0], (typeof made)[0], (typeof made)[0]];

    for (const call of made) {
      // The network is closed to ffmpeg too: only the local file protocol may be used, and it never waits for input.
      const whitelist = call.args.indexOf('-protocol_whitelist');
      expect(whitelist).toBeGreaterThanOrEqual(0);
      expect(call.args[whitelist + 1]).toBe('file');
      expect(call.args).not.toContain('-y'); // never told to overwrite anything
      const input = call.args[call.args.indexOf('-i') + 1]!;
      expect(isAbsolute(input)).toBe(true); // so a file name can never be read as an option
    }
    for (const call of [decode, encode]) {
      expect(call.args).toContain('-nostdin');
      expect(call.args.slice(call.args.indexOf('-loglevel'), call.args.indexOf('-loglevel') + 2)).toEqual(['-loglevel', 'error']);
      expect(call.args).toContain('-map_metadata');
      expect(isAbsolute(call.args.at(-1)!)).toBe(true);
    }
    expect(probe.args).toContain('-show_streams');
    // Decode: first audio stream only, no video/subtitles/data, written into a private work folder.
    expect(decode.args.slice(decode.args.indexOf('-map'), decode.args.indexOf('-map') + 2)).toEqual(['-map', '0:a:0']);
    for (const flag of ['-vn', '-sn', '-dn']) expect(decode.args).toContain(flag);
    expect(basename(dirname(decode.args.at(-1)!))).toMatch(/^mediawisp-silence-/);
    // Encode: from our own temporary WAV, into a hidden .part file next to the final name (which is created last, atomically).
    expect(basename(dirname(encode.args[encode.args.indexOf('-i') + 1]!))).toMatch(/^mediawisp-silence-/);
    expect(encode.args.at(-1)).toMatch(/\.out\.mp3\.[0-9a-f]{12}\.part$/);
  });

  it('is not fooled by a file name full of shell syntax', async () => {
    const dir = await tmp.make();
    const wav = await writeWav(join(dir, 'plain.wav'), talk());
    const hostile = join(dir, 'a $(touch PWNED1) `touch PWNED2`; touch PWNED3 & "q" \'s\' -i -f.mp3');
    await transcode(wav, hostile);
    const result = await analyzeFile({ inputPath: hostile });
    expect(result.result.cutCount).toBe(1);
    expect(result.input.decoder).toBe('ffmpeg');
    const out = await removeSilenceFile({ inputPath: hostile, outputPath: join(dir, 'out.wav') });
    expect(out.outputPath).toBe(join(dir, 'out.wav'));
    const names = await listAll(dir);
    expect(names.filter((name) => name.startsWith('PWNED'))).toEqual([]);
    expect(existsSync(join(process.cwd(), 'PWNED1'))).toBe(false);
  });
});

describe.skipIf(!posix)('when ffmpeg misbehaves', () => {
  async function fakeEnv(ffmpegScript: string, ffprobeScript = 'echo "ffprobe version 9.9-fake"'): Promise<NodeJS.ProcessEnv> {
    const bin = await tmp.make('msr-fake-');
    const banner = 'case "$*" in *-version*) echo "ffmpeg version 9.9-fake"; exit 0;; esac';
    await writeFakeTool(bin, 'ffmpeg', `${banner}\n${ffmpegScript}`);
    await writeFakeTool(bin, 'ffprobe', `case "$*" in *-version*) echo "ffprobe version 9.9-fake"; exit 0;; esac\n${ffprobeScript}`);
    return { ...process.env, [FFMPEG_ENV]: bin };
  }

  it('explains a missing MP3 encoder and leaves nothing behind', async () => {
    const dir = await tmp.make();
    const wav = await writeWav(join(dir, 'in.wav'), talk());
    const env = await fakeEnv(`echo "Unknown encoder 'libmp3lame'" >&2; exit 1`);
    const scratch = await tmp.scratch();
    const error = await failure(removeSilenceFile({ inputPath: wav, outputPath: join(dir, 'out.mp3') }, { env }));
    expect(error.code).toBe('ffmpeg-failed');
    expect(error.message).toContain("Unknown encoder 'libmp3lame'");
    expect(error.hint).toMatch(/no MP3 encoder.*\.m4a, \.flac or \.wav/);
    expect(await listAll(dir)).toEqual(['in.wav']);
    expect(await listAll(scratch)).toEqual([]);
  });

  it("shows the last lines of ffmpeg's own explanation for any other failure", async () => {
    const dir = await tmp.make();
    const wav = await writeWav(join(dir, 'in.wav'), talk());
    const env = await fakeEnv(`printf 'line one\\nline two\\nthe real reason\\n' >&2; exit 1`);
    const error = await failure(removeSilenceFile({ inputPath: wav, outputPath: join(dir, 'out.flac') }, { env }));
    expect(error.code).toBe('ffmpeg-failed');
    expect(error.message).toMatch(/ffmpeg failed while encoding FLAC: line one \| line two \| the real reason$/);
  });

  it('stops promptly, with "cancelled", when asked to while ffprobe is still working', async () => {
    const dir = await tmp.make();
    const input = join(dir, 'song.mp3');
    await writeFile(input, Buffer.alloc(4096, 7));
    const env = await fakeEnv('exit 1', 'exec sleep 30');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const started = Date.now();
    const error = await failure(analyzeFile({ inputPath: input }, { env, signal: controller.signal }));
    expect(error.code).toBe('cancelled');
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
