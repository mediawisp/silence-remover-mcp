import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PcmSource } from '@/core/audio';
import { describePresets } from '@/engine';
import { VERSION } from '@/version';
import { listAll, sha256, useTempDirs } from '../helpers/env';
import { buildMono } from '../helpers/signals';
import { writeWav } from '../helpers/wavfile';
import { CLI, run, sleep, start } from './harness';

const tmp = useTempDirs();

const talk = (): PcmSource =>
  buildMono(16000, [
    { kind: 'tone', seconds: 1 },
    { kind: 'silence', seconds: 1.5 },
    { kind: 'tone', seconds: 1 },
  ]);

describe('the built command line program, as a separate process', () => {
  it('is an executable script: it starts with a node shebang', async () => {
    expect((await readFile(CLI, 'utf8')).startsWith('#!/usr/bin/env node\n')).toBe(true);
  });

  it('prints its version and exits 0', async () => {
    expect(await run(['--version'])).toEqual({ code: 0, signal: null, stdout: `silence-remover-mcp ${VERSION}\n`, stderr: '' });
  });

  it('prints the presets as JSON, the same description the MCP tool gives', async () => {
    const result = await run(['presets', '--json']);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(describePresets());
  });

  it('uses the exit codes it documents: 0 done, 1 failed, 2 wrong usage', async () => {
    const dir = await tmp.make();
    const file = await writeWav(join(dir, 'talk.wav'), talk());
    expect((await run(['analyze', file])).code).toBe(0);
    const failed = await run(['analyze', join(dir, 'nothere.wav')]);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toMatch(/^Error \(input-not-found\)/);
    const misuse = await run(['analyze']);
    expect(misuse.code).toBe(2);
    expect(misuse.stderr).toMatch(/^Error: analyze needs a file\./);
  });

  it('removes silence, writes next to the input, and refuses to replace its own earlier result', async () => {
    const dir = await tmp.make();
    const file = await writeWav(join(dir, 'talk.wav'), talk());
    const before = await sha256(file);
    const first = await run(['remove', file]);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain(`Wrote ${join(dir, 'talk.trimmed.wav')}`);
    expect(first.stderr).toBe('');
    const result = join(dir, 'talk.trimmed.wav');
    const written = await sha256(result);

    const second = await run(['remove', file]);
    expect(second.code).toBe(1);
    expect(second.stderr).toMatch(/already exists, and existing files are never overwritten/);
    expect(await sha256(result)).toBe(written);
    expect(await sha256(file)).toBe(before);
    expect(await listAll(dir)).toEqual(['talk.trimmed.wav', 'talk.wav']);
  });

  it('with no arguments and nothing on stdin it starts the MCP server, sees the end of input and leaves quietly', async () => {
    const result = await run([]);
    expect(result).toMatchObject({ code: 0, signal: null, stdout: '', stderr: '' });
  });

  it('on Ctrl+C (SIGINT) stops the job, exits 130 and leaves nothing behind', async () => {
    const dir = await tmp.make();
    const file = await writeWav(join(dir, 'long.wav'), buildMono(16000, [{ kind: 'noise', seconds: 600, amp: 0.05 }]));
    const job = start(['remove', file, '--mode', 'vad', '-o', join(dir, 'clean.wav')]);
    await sleep(1500);
    expect(job.child.exitCode).toBeNull();
    job.child.kill('SIGINT');
    const finished = await job.finished;
    expect(finished.code).toBe(130);
    expect(finished.stderr).toContain('Cancelled. Nothing was left behind.');
    expect(await listAll(dir)).toEqual(['long.wav']);
  });

  it('batch: exit code 1 when a file failed, and the good ones are still written', async () => {
    const dir = await tmp.make();
    await writeWav(join(dir, 'a.wav'), talk());
    await writeFile(join(dir, 'b.wav'), 'not audio at all'.repeat(50));
    const result = await run(['batch', dir, '--out-dir', join(dir, 'clean'), '--json']);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ total: 2, done: 1, failed: 1 });
    expect(await listAll(join(dir, 'clean'))).toEqual(['a.trimmed.wav']);
  });

  it('doctor reports a healthy installation', async () => {
    const result = await run(['doctor', '--json']);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ version: VERSION, node: { ok: true }, voiceModel: { ok: true } });
  });
});
