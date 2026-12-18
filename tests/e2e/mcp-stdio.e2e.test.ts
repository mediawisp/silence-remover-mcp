import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { PcmSource } from '@/core/audio';
import { SERVER_NAME } from '@/mcp/server';
import { VERSION } from '@/version';
import { hasFfmpeg, listAll, transcode, useTempDirs } from '../helpers/env';
import { buildMono } from '../helpers/signals';
import { writeWav } from '../helpers/wavfile';
import { alive, call, connect, sleep, start, textOf } from './harness';

const tmp = useTempDirs();

const talk = (): PcmSource =>
  buildMono(16000, [
    { kind: 'tone', seconds: 1 },
    { kind: 'silence', seconds: 1.5 },
    { kind: 'tone', seconds: 1 },
  ]);

/** Long enough that voice detection runs for several seconds: time to cancel it. */
const longRecording = (seconds: number): PcmSource =>
  buildMono(16000, [
    { kind: 'noise', seconds: seconds / 2, amp: 0.05 },
    { kind: 'silence', seconds: 2 },
    { kind: 'noise', seconds: seconds / 2, amp: 0.05, seed: 11 },
  ]);

describe('the built MCP server, started the way an AI tool starts it', () => {
  it('starts without arguments, introduces itself, and lists four tools with complete descriptions', async () => {
    const connection = await connect();
    expect(connection.client.getServerVersion()).toMatchObject({ name: SERVER_NAME, version: VERSION });
    expect(connection.client.getInstructions()).toMatch(/analyze_silence/);

    const { tools } = await connection.client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(['analyze_silence', 'batch_remove_silence', 'list_presets', 'remove_silence']);
    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description!.length, tool.name).toBeGreaterThan(80);
      expect(tool.inputSchema.type, tool.name).toBe('object');
      expect(tool.outputSchema, tool.name).toBeDefined();
      expect(tool.annotations?.openWorldHint, tool.name).toBe(false);
    }
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));
    expect(byName.list_presets?.readOnlyHint).toBe(true);
    expect(byName.analyze_silence?.readOnlyHint).toBe(true);
    expect(byName.remove_silence).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.batch_remove_silence).toMatchObject({ readOnlyHint: false, destructiveHint: false });

    // stdout carried protocol and nothing else (anything else would have been a parse error), and nothing went to stderr.
    expect(connection.errors).toEqual([]);
    expect(connection.stderr()).toBe('');
  });

  it('also starts through the explicit "mcp" command', async () => {
    const connection = await connect({ args: ['mcp'] });
    const presets = await call(connection, 'list_presets', {});
    expect((presets.presets as unknown[]).length).toBe(3);
  });

  it('analyzes, removes and batches real files, and never replaces a result', async () => {
    const dir = await tmp.make();
    const file = await writeWav(join(dir, 'talk.wav'), talk());
    const connection = await connect();

    const analysis = await call(connection, 'analyze_silence', { inputPath: file, edlFormat: 'json' });
    expect(analysis.result).toMatchObject({ cutCount: 1 });
    const edl = JSON.parse((analysis.edl as { content: string }).content) as { removeRanges: unknown[] };
    expect(edl.removeRanges).toHaveLength(1);
    expect(await listAll(dir)).toEqual(['talk.wav']);

    const removed = await call(connection, 'remove_silence', { inputPath: file });
    expect(removed.outputPath).toBe(join(dir, 'talk.trimmed.wav'));
    expect((await readFile(join(dir, 'talk.trimmed.wav'))).subarray(0, 4).toString()).toBe('RIFF');
    const result = removed.result as { resultSeconds: number };
    expect(result.resultSeconds).toBeGreaterThan(2);
    expect(result.resultSeconds).toBeLessThan(2.6);

    const again = (await connection.client.callTool({ name: 'remove_silence', arguments: { inputPath: file } })) as CallToolResult;
    expect(again.isError).toBe(true);
    expect(textOf(again)).toMatch(/already exists/);

    await writeWav(join(dir, 'b.wav'), talk());
    const batch = await call(connection, 'batch_remove_silence', { inputDir: dir, outputDir: join(dir, 'clean') });
    expect(batch).toMatchObject({ total: 2, done: 2, failed: 0 });
    expect(await listAll(join(dir, 'clean'))).toEqual(['b.trimmed.wav', 'talk.trimmed.wav']);

    expect(connection.errors).toEqual([]);
    expect(connection.stderr()).toBe('');
  });

  it('reports a failure as a tool error the model can act on, and keeps serving', async () => {
    const dir = await tmp.make();
    const connection = await connect();
    const missing = (await connection.client.callTool({ name: 'analyze_silence', arguments: { inputPath: join(dir, 'nothere.wav') } })) as CallToolResult;
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toMatch(/File not found/);
    const wrong = (await connection.client.callTool({ name: 'analyze_silence', arguments: { inputPath: join(dir, 'x.wav'), overwrite: true } })) as CallToolResult;
    expect(wrong.isError).toBe(true);
    expect((await call(connection, 'list_presets', {})).presets).toBeDefined();
  });

  it('degrades gracefully without ffmpeg: WAV keeps working, other formats say what to install', async () => {
    const dir = await tmp.make();
    const file = await writeWav(join(dir, 'talk.wav'), talk());
    const connection = await connect({ env: { MEDIAWISP_FFMPEG: join(dir, 'no-such-ffmpeg') } });
    expect((await call(connection, 'analyze_silence', { inputPath: file })).result).toMatchObject({ cutCount: 1 });

    const toMp3 = (await connection.client.callTool({ name: 'remove_silence', arguments: { inputPath: file, outputPath: join(dir, 'out.mp3') } })) as CallToolResult;
    expect(toMp3.isError).toBe(true);
    expect(textOf(toMp3)).toMatch(/ffmpeg/i);
    expect(textOf(toMp3)).toMatch(/install/i);
    expect(await listAll(dir)).toEqual(['talk.wav']);

    await writeFile(join(dir, 'song.mp3'), Buffer.from('not really an mp3'.repeat(100)));
    const fromMp3 = (await connection.client.callTool({ name: 'analyze_silence', arguments: { inputPath: join(dir, 'song.mp3') } })) as CallToolResult;
    expect(fromMp3.isError).toBe(true);
    expect(textOf(fromMp3)).toMatch(/ffmpeg/i);
  });

  it('sends progress for a long job, rising and within bounds', async () => {
    const dir = await tmp.make();
    const file = await writeWav(join(dir, 'long.wav'), longRecording(240));
    const connection = await connect();
    const events: { progress: number; total?: number | undefined; message?: string | undefined }[] = [];
    const result = (await connection.client.callTool({ name: 'analyze_silence', arguments: { inputPath: file, mode: 'vad' } }, undefined, {
      onprogress: (event) => events.push(event),
      timeout: 120_000,
    })) as CallToolResult;
    expect(result.isError).not.toBe(true);
    expect(events.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < events.length; i += 1) expect(events[i]!.progress).toBeGreaterThanOrEqual(events[i - 1]!.progress);
    expect(events.every((event) => event.total === 1000 && event.progress >= 0 && event.progress <= 1000)).toBe(true);
    expect(events.some((event) => /silence|speech|Looking/i.test(event.message ?? ''))).toBe(true);
  });

  it('stops a job the client cancels, and leaves no partial output', async () => {
    const dir = await tmp.make();
    const file = await writeWav(join(dir, 'long.wav'), longRecording(360));
    const out = join(dir, 'out');
    const connection = await connect();
    const controller = new AbortController();
    const pending = connection.client.callTool({ name: 'remove_silence', arguments: { inputPath: file, outputPath: join(out, 'long.clean.wav'), mode: 'vad' } }, undefined, {
      signal: controller.signal,
      timeout: 120_000,
    });
    await sleep(1200);
    controller.abort();
    await expect(pending).rejects.toBeDefined();

    // The next call is only answered after the cancelled job has let go of the queue: proof that it really stopped.
    expect((await call(connection, 'list_presets', {})).presets).toBeDefined();
    expect(await readdir(out).catch(() => [])).toEqual([]);
    expect((await listAll(dir)).filter((name) => name !== 'out')).toEqual(['long.wav']);
  });

  it.skipIf(!hasFfmpeg)('cancelling a job that decodes through ffmpeg leaves nothing in the temporary folder', async () => {
    const dir = await tmp.make();
    const scratch = await tmp.make('msr-e2e-tmp-');
    const wav = await writeWav(join(dir, 'long.wav'), longRecording(360));
    const mp3 = join(dir, 'long.mp3');
    await transcode(wav, mp3);
    const connection = await connect({ env: { TMPDIR: scratch, TEMP: scratch, TMP: scratch } });
    const controller = new AbortController();
    const pending = connection.client.callTool({ name: 'remove_silence', arguments: { inputPath: mp3, outputPath: join(dir, 'clean.mp3'), mode: 'vad' } }, undefined, {
      signal: controller.signal,
      timeout: 120_000,
    });
    await sleep(1500);
    controller.abort();
    await expect(pending).rejects.toBeDefined();
    expect((await call(connection, 'list_presets', {})).presets).toBeDefined();
    expect(await listAll(scratch)).toEqual([]);
    expect(await listAll(dir)).toEqual(['long.mp3', 'long.wav']);
  });

  it('ends by itself, quickly, when the client closes stdin', async () => {
    const connection = await connect();
    const pid = connection.transport.pid!;
    expect(alive(pid)).toBe(true);
    const started = Date.now();
    await connection.client.close();
    // The SDK waits 2 s for the server to leave before it resorts to SIGTERM: leaving sooner means it noticed the closed pipe.
    expect(Date.now() - started).toBeLessThan(1500);
    expect(alive(pid)).toBe(false);
  });

  it('exits cleanly on SIGTERM in the middle of a job, without leaving a partial file', async () => {
    const dir = await tmp.make();
    const file = await writeWav(join(dir, 'long.wav'), longRecording(600));
    const server = start(['mcp'], { stdin: 'pipe' });
    const send = (message: unknown): void => void server.child.stdin!.write(`${JSON.stringify(message)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } } });
    for (let waited = 0; !server.output.stdout.includes('"id":1') && waited < 15_000; waited += 50) await sleep(50);
    expect(server.output.stdout).toContain('"id":1');
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'remove_silence', arguments: { inputPath: file, mode: 'vad' } } });
    await sleep(1500);
    expect(server.child.exitCode).toBeNull();
    server.child.kill('SIGTERM');
    const finished = await Promise.race([server.finished, sleep(10_000).then(() => 'still running' as const)]);
    expect(finished).not.toBe('still running');
    expect(finished).toMatchObject({ code: 0, signal: null });
    expect(await listAll(dir)).toEqual(['long.wav']);
    expect(server.output.stderr).toBe('');
    // Whatever the server printed before it left was protocol, one JSON message per line.
    for (const line of server.output.stdout.split('\n').filter(Boolean)) expect(() => JSON.parse(line)).not.toThrow();
  });
});
