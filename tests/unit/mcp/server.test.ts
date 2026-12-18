import { readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { PcmSource } from '@/core/audio';
import { describePresets } from '@/engine';
import { liveTempCount } from '@/engine/paths';
import { createMcpApp, SERVER_NAME, type McpApp, type McpAppOptions } from '@/mcp/server';
import { VERSION } from '@/version';
import { listAll, sha256, useTempDirs } from '../../helpers/env';
import { buildMono } from '../../helpers/signals';
import { writeWav } from '../../helpers/wavfile';

const tmp = useTempDirs();

/** 3.5 s: tone, a 1.5 s pause, tone. With the default preset exactly one cut of about 1.2 s is expected. */
const talk = (): PcmSource =>
  buildMono(16000, [
    { kind: 'tone', seconds: 1 },
    { kind: 'silence', seconds: 1.5 },
    { kind: 'tone', seconds: 1 },
  ]);

/** 12 s of which 10 are silence: far more than 40 % would go. */
const mostlyPause = (): PcmSource =>
  buildMono(16000, [
    { kind: 'tone', seconds: 1 },
    { kind: 'silence', seconds: 10 },
    { kind: 'tone', seconds: 1 },
  ]);

/** Long enough that voice detection is still busy a moment after the first progress update arrives. */
const longRecording = (seconds: number): PcmSource =>
  buildMono(16000, [
    { kind: 'noise', seconds: seconds / 2, amp: 0.05 },
    { kind: 'silence', seconds: 2 },
    { kind: 'noise', seconds: seconds / 2, amp: 0.05, seed: 11 },
  ]);

const open: { app: McpApp; client: Client }[] = [];

/** A real MCP client (the official SDK) talking to the server, as a host would. */
async function connect(options: McpAppOptions = {}): Promise<{ app: McpApp; client: Client }> {
  const app = createMcpApp({ progressIntervalMs: 0, log: () => undefined, ...options });
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([app.server.connect(serverSide), client.connect(clientSide)]);
  // The client checks every structured result against the tool's output schema, but only for tools it has listed.
  await client.listTools();
  const pair = { app, client };
  open.push(pair);
  return pair;
}

afterEach(async () => {
  for (const { app, client } of open.splice(0)) {
    app.shutdown();
    await client.close();
  }
});

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

const texts = (result: CallToolResult): string[] => result.content.flatMap((block) => (block.type === 'text' ? [block.text] : []));
// What comes over the wire is plain JSON; the tests assert on its shape, so a loose type is the honest one.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const data = <T = Record<string, any>>(result: CallToolResult): T => {
  expect(result.isError, texts(result).join('\n')).not.toBe(true);
  return result.structuredContent as T;
};
const errorText = (result: CallToolResult): string => {
  expect(result.isError).toBe(true);
  return texts(result).join('\n');
};

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

describe('what a host sees', () => {
  it('introduces itself and tells the model how to use the tools', async () => {
    const { client } = await connect();
    expect(client.getServerVersion()).toMatchObject({ name: SERVER_NAME, version: VERSION, websiteUrl: 'https://mediawisp.com/' });
    const instructions = client.getInstructions() ?? '';
    expect(instructions).toContain('analyze_silence first');
    expect(instructions).toContain('never overwritten');
    expect(instructions).toContain('https://mediawisp.com/');
    expect(client.getServerCapabilities()).toMatchObject({ tools: {} });
  });

  it('offers exactly the four tools, with strict schemas and honest annotations', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(['analyze_silence', 'batch_remove_silence', 'list_presets', 'remove_silence']);
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description, tool.name).toBeTruthy();
      expect(tool.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
      expect(tool.outputSchema, tool.name).toMatchObject({ type: 'object' });
      expect(tool.annotations?.openWorldHint, tool.name).toBe(false);
    }
    // Reading never changes anything.
    for (const name of ['list_presets', 'analyze_silence']) expect(byName[name]?.annotations?.readOnlyHint, name).toBe(true);
    // Writing only ever adds files: nothing is replaced or deleted.
    for (const name of ['remove_silence', 'batch_remove_silence']) {
      expect(byName[name]?.annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    }
  });

  it('describes every parameter, so an agent does not have to guess', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    for (const tool of tools) {
      const properties = (tool.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
      for (const [name, schema] of Object.entries(properties)) {
        expect(schema.description?.length ?? 0, `${tool.name}.${name}`).toBeGreaterThan(20);
      }
    }
  });

  it('has no way to overwrite: neither tool takes an overwrite argument', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    for (const tool of tools) {
      expect(
        Object.keys(tool.inputSchema.properties ?? {}).filter((key) => /overwrite|force|replace/i.test(key)),
        tool.name,
      ).toEqual([]);
    }
  });

  it('keeps the numbers in the parameter descriptions equal to the limits the engine enforces', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const analyze = tools.find((tool) => tool.name === 'analyze_silence')!;
    const props = analyze.inputSchema.properties as Record<string, { description: string; minimum?: number; maximum?: number }>;
    expect(props.thresholdDbfs).toMatchObject({ minimum: -70, maximum: -15 });
    expect(props.thresholdDbfs!.description).toContain('-70 to -15');
    expect(props.minSilenceMs).toMatchObject({ minimum: 100, maximum: 5000 });
    expect(props.vadSensitivity).toMatchObject({ minimum: 0, maximum: 1 });
    expect(props.preset!.description).toContain('"natural-podcast": -40 dBFS, pauses of 700 ms or more shortened to 300 ms');
  });
});

describe('list_presets', () => {
  it('returns the same guide as the library, as structured content and as text', async () => {
    const { client } = await connect();
    const result = await call(client, 'list_presets');
    expect(data(result)).toEqual(JSON.parse(JSON.stringify(describePresets())));
    const [summary, json] = texts(result);
    expect(summary).toContain('3 presets');
    expect(JSON.parse(json!)).toEqual(result.structuredContent);
  });
});

describe('analyze_silence', () => {
  it('reports what would happen and changes nothing at all', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const input = await writeWav(join(dir, 'episode.wav'), talk());
    const before = await sha256(input);

    const result = await call(client, 'analyze_silence', { inputPath: input });
    const report = data(result);

    expect(report.input).toMatchObject({ path: input, container: 'wav', decoder: 'native', sampleRate: 16000, channels: 1 });
    expect(report.input.durationSeconds).toBeCloseTo(3.5, 2);
    expect(report.settings).toMatchObject({ preset: 'natural-podcast', mode: 'threshold', operation: 'shorten', thresholdDbfs: -40 });
    expect(report.result.cutCount).toBe(1);
    expect(report.result.removedSeconds).toBeGreaterThan(1);
    expect(report.result.removedSeconds).toBeLessThan(1.5);
    expect(report.cuts).toMatchObject({ total: 1, shown: 1 });
    expect(report.needsReview).toBe(false);
    expect(report.reviewAdvice).toBeNull();
    expect(report.edl).toBeUndefined();
    // The tool never writes, so it has nothing to say about a cut list file (that is for the command line).
    expect(report).not.toHaveProperty('edlPath');

    expect(texts(result)[0]).toBe(report.summary);
    expect(JSON.parse(texts(result)[1]!)).toEqual(result.structuredContent);
    expect(await sha256(input)).toBe(before);
    expect(await listAll(dir)).toEqual(['episode.wav']);
  });

  it('returns the cut list inline when asked, without putting the file name in unless asked', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const input = await writeWav(join(dir, 'private-interview.wav'), talk());

    const json = data(await call(client, 'analyze_silence', { inputPath: input, edlFormat: 'json' }));
    expect(json.edl.format).toBe('json');
    const edl = JSON.parse(json.edl.content);
    expect(edl.removeRanges).toHaveLength(1);
    expect(json.edl.content).not.toContain('private-interview');
    expect(edl.sourceFileName).toBeUndefined();

    const named = data(await call(client, 'analyze_silence', { inputPath: input, edlFormat: 'json', includeFileName: true }));
    expect(JSON.parse(named.edl.content).sourceFileName).toBe('private-interview.wav');

    const csv = data(await call(client, 'analyze_silence', { inputPath: input, edlFormat: 'csv' }));
    expect(csv.edl.content.split('\n')[0]).toBe('index,start_frame,end_frame,start_seconds,end_seconds,duration_seconds,sample_rate');
    expect(await listAll(dir)).toEqual(['private-interview.wav']);
  });

  it('flags a recording that would lose most of its length, and says where to look', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const input = await writeWav(join(dir, 'mostly-pause.wav'), mostlyPause());
    const result = await call(client, 'analyze_silence', { inputPath: input });
    const report = data(result);
    expect(report.needsReview).toBe(true);
    expect(report.reviewReason).toBe('high-removal');
    expect(report.reviewAdvice).toContain('https://mediawisp.com/');
    // The advice is in the plain-language block too, not only buried in the JSON.
    expect(texts(result)[0]).toContain('https://mediawisp.com/');
  });

  it('limits how many cuts are listed but always counts them all', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const pieces = Array.from({ length: 6 }, () => [
      { kind: 'tone' as const, seconds: 0.8 },
      { kind: 'silence' as const, seconds: 1.2 },
    ]).flat();
    const input = await writeWav(join(dir, 'many.wav'), buildMono(16000, pieces));
    const report = data(await call(client, 'analyze_silence', { inputPath: input, maxCuts: 2 }));
    expect(report.cuts.shown).toBe(2);
    expect(report.cuts.total).toBeGreaterThan(2);
    expect(report.result.cutCount).toBe(report.cuts.total);
  });

  it('puts the settings the caller chose into the report', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const input = await writeWav(join(dir, 'a.wav'), talk());
    const report = data(await call(client, 'analyze_silence', { inputPath: input, preset: 'tight-narration', thresholdDbfs: -30, operation: 'remove' }));
    expect(report.settings).toMatchObject({ basePreset: 'tight-narration', preset: 'custom', thresholdDbfs: -30, operation: 'remove', minSilenceMs: 350 });
  });
});

describe('arguments the host sends wrongly', () => {
  it('rejects an argument that does not exist, so a made-up "overwrite" cannot be believed', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const input = await writeWav(join(dir, 'a.wav'), talk());
    const message = errorText(await call(client, 'remove_silence', { inputPath: input, overwrite: true }));
    expect(message).toContain('Unrecognized key');
    expect(message).toContain('overwrite');
    expect(await listAll(dir)).toEqual(['a.wav']);
  });

  it.each([
    ['a threshold above the range', { thresholdDbfs: -10 }, 'thresholdDbfs'],
    ['a threshold below the range', { thresholdDbfs: -80 }, 'thresholdDbfs'],
    ['an unknown mode', { mode: 'loud' }, 'mode'],
    ['an unknown preset', { preset: 'radio' }, 'preset'],
    ['a minimum silence of zero', { minSilenceMs: 0 }, 'minSilenceMs'],
    ['text where a number belongs', { paddingMs: 'a lot' }, 'paddingMs'],
    ['a sensitivity above 1', { vadSensitivity: 1.5 }, 'vadSensitivity'],
  ])('rejects %s and names the parameter', async (_label, extra, field) => {
    const { client } = await connect();
    const dir = await tmp.make();
    const input = await writeWav(join(dir, 'a.wav'), talk());
    const message = errorText(await call(client, 'analyze_silence', { inputPath: input, ...extra }));
    expect(message).toContain(field);
  });

  it('rejects a missing path', async () => {
    const { client } = await connect();
    expect(errorText(await call(client, 'analyze_silence', {}))).toContain('inputPath');
  });

  it('rejects an unsupported bit rate', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const input = await writeWav(join(dir, 'a.wav'), talk());
    expect(errorText(await call(client, 'remove_silence', { inputPath: input, bitrateKbps: 100 }))).toContain('bitrateKbps');
  });
});

describe('files that cannot be used', () => {
  it('says how to fix a missing file', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const message = errorText(await call(client, 'analyze_silence', { inputPath: join(dir, 'nope.wav') }));
    expect(message).toMatch(/^input-not-found: /);
    expect(message).toContain('Hint: Use an absolute path');
  });

  it('refuses a folder, a web address and a file that is not audio', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const notAudio = join(dir, 'notes.wav');
    await writeFile(notAudio, 'this is not audio, only a text file pretending to be one');
    expect(errorText(await call(client, 'analyze_silence', { inputPath: dir }))).toMatch(/^input-not-a-file: /);
    expect(errorText(await call(client, 'analyze_silence', { inputPath: 'https://example.com/a.wav' }))).toMatch(/^invalid-argument: /);
    expect(errorText(await call(client, 'analyze_silence', { inputPath: notAudio }))).toMatch(/^(invalid-audio|unsupported-format): /);
  });

  it('degrades with an install hint when ffmpeg is needed but absent', async () => {
    const dir = await tmp.make();
    const { client } = await connect({ env: { ...process.env, MEDIAWISP_FFMPEG: join(dir, 'no-such-ffmpeg'), MEDIAWISP_FFPROBE: join(dir, 'no-such-ffprobe') } });
    const input = join(dir, 'episode.mp3');
    await writeFile(input, Buffer.alloc(2048, 1));
    const message = errorText(await call(client, 'analyze_silence', { inputPath: input }));
    expect(message).toMatch(/^ffmpeg-missing: /);
    expect(message).toContain('Hint:');
    expect(message).toContain('https://mediawisp.com/');
    expect(message).toMatch(/ffmpeg/i);
  });

  it('refuses a recording that would not fit the memory limit, and says how to split it', async () => {
    const { client } = await connect({ maxMemoryBytes: 1024 * 1024 });
    const dir = await tmp.make();
    const input = await writeWav(join(dir, 'a.wav'), talk());
    const message = errorText(await call(client, 'remove_silence', { inputPath: input }));
    expect(message).toMatch(/^too-large: /);
    expect(message).toContain('MEDIAWISP_MAX_MEMORY_MB');
    expect(await listAll(dir)).toEqual(['a.wav']);
  });
});

describe('remove_silence', () => {
  it('writes <name>.trimmed.wav next to the input, shorter, and leaves the input untouched', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const input = await writeWav(join(dir, 'episode.wav'), talk());
    const before = await sha256(input);

    const result = await call(client, 'remove_silence', { inputPath: input });
    const report = data(result);

    expect(report.outputPath).toBe(join(dir, 'episode.trimmed.wav'));
    expect(report.dryRun).toBe(false);
    expect(report.wouldWritePath).toBeNull();
    expect(report.outputFormat).toBe('wav');
    expect(report.result.resultSeconds).toBeLessThan(report.result.originalSeconds);
    expect(report.result.cutCount).toBe(1);
    expect(report.outputBytes).toBe((await stat(report.outputPath)).size);
    expect(texts(result)[0]).toContain(report.outputPath);
    expect(await sha256(input)).toBe(before);
    expect(await listAll(dir)).toEqual(['episode.trimmed.wav', 'episode.wav']);
  });

  it('never replaces an existing result: the second call fails and the first result stays as it was', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const input = await writeWav(join(dir, 'episode.wav'), talk());
    const first = data(await call(client, 'remove_silence', { inputPath: input }));
    const written = await sha256(first.outputPath);

    const message = errorText(await call(client, 'remove_silence', { inputPath: input, preset: 'tight-narration' }));
    expect(message).toMatch(/^output-exists: /);
    expect(await sha256(first.outputPath)).toBe(written);
    expect(await listAll(dir)).toEqual(['episode.trimmed.wav', 'episode.wav']);
  });

  it('never writes over its own input, whichever way the path is spelled', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const input = await writeWav(join(dir, 'episode.wav'), talk());
    const link = join(dir, 'alias.wav');
    await symlink(input, link);
    const before = await sha256(input);
    for (const outputPath of [input, link, join(dir, '.', 'episode.wav')]) {
      expect(errorText(await call(client, 'remove_silence', { inputPath: input, outputPath }))).toMatch(/^output-(is-input|exists): /);
    }
    expect(await sha256(input)).toBe(before);
  });

  it('writes to the requested path and creates the folder for it', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const input = await writeWav(join(dir, 'episode.wav'), talk());
    const outputPath = join(dir, 'cleaned', 'episode-short.wav');
    const result = await call(client, 'remove_silence', { inputPath: input, outputPath });
    expect(data(result).outputPath).toBe(outputPath);
    expect(await exists(outputPath)).toBe(true);
  });

  it('plans without writing audio on a dryRun, and still writes the cut list when asked', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const input = await writeWav(join(dir, 'episode.wav'), talk());
    const edlPath = join(dir, 'episode.cuts.json');

    const report = data(await call(client, 'remove_silence', { inputPath: input, dryRun: true, edlPath }));
    expect(report.dryRun).toBe(true);
    expect(report.outputPath).toBeNull();
    expect(report.wouldWritePath).toBe(join(dir, 'episode.trimmed.wav'));
    expect(report.outputBytes).toBeNull();
    expect(report.edlPath).toBe(edlPath);
    expect(await listAll(dir)).toEqual(['episode.cuts.json', 'episode.wav']);
    const edl = JSON.parse(await readFile(edlPath, 'utf8'));
    expect(edl.removeRanges).toHaveLength(1);
    expect(edl.sourceFileName).toBeUndefined();
  });

  it('refuses to replace an existing cut list, and then writes no audio either', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const input = await writeWav(join(dir, 'episode.wav'), talk());
    const edlPath = join(dir, 'cuts.csv');
    await writeFile(edlPath, 'keep me');
    expect(errorText(await call(client, 'remove_silence', { inputPath: input, edlPath }))).toMatch(/^output-exists: /);
    expect(await readFile(edlPath, 'utf8')).toBe('keep me');
    expect(await listAll(dir)).toEqual(['cuts.csv', 'episode.wav']);
  });

  it('writes a CSV cut list chosen by the file extension', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const input = await writeWav(join(dir, 'episode.wav'), talk());
    const edlPath = join(dir, 'cuts.csv');
    data(await call(client, 'remove_silence', { inputPath: input, edlPath }));
    expect((await readFile(edlPath, 'utf8')).split('\n')[0]).toBe('index,start_frame,end_frame,start_seconds,end_seconds,duration_seconds,sample_rate');
  });

  it('passes on the review advice for a recording that loses most of its length', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const input = await writeWav(join(dir, 'mostly-pause.wav'), mostlyPause());
    const result = await call(client, 'remove_silence', { inputPath: input });
    const report = data(result);
    expect(report.needsReview).toBe(true);
    expect(report.reviewReason).toBe('high-removal');
    expect(texts(result)[0]).toContain('https://mediawisp.com/');
  });
});

describe('batch_remove_silence', () => {
  it('processes a folder, keeps going past a broken file, and then skips what is already done', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    await writeWav(join(dir, '01-intro.wav'), talk());
    await writeWav(join(dir, '02-main.wav'), mostlyPause());
    await writeFile(join(dir, '03-broken.wav'), 'RIFF....WAVE-but-not-really');
    await writeFile(join(dir, 'notes.txt'), 'not audio, ignored');

    const first = data(await call(client, 'batch_remove_silence', { inputDir: dir }));
    expect(first).toMatchObject({ total: 3, done: 2, failed: 1, skipped: 0, stoppedBecause: null });
    expect(first.files.map((file: { status: string }) => file.status)).toEqual(['done', 'done', 'failed']);
    expect(first.files[2].error.code).toMatch(/invalid-audio|unsupported-format/);
    expect(first.needsReview).toHaveLength(1);
    expect(first.needsReview[0].inputPath).toBe(join(dir, '02-main.wav'));
    expect(first.reviewAdvice).toContain('https://mediawisp.com/');
    expect(first.totalSavedSeconds).toBeGreaterThan(10);
    expect(await listAll(dir)).toEqual(['01-intro.trimmed.wav', '01-intro.wav', '02-main.trimmed.wav', '02-main.wav', '03-broken.wav', 'notes.txt']);

    const hashes = await Promise.all(['01-intro.trimmed.wav', '02-main.trimmed.wav'].map((name) => sha256(join(dir, name))));
    const again = data(await call(client, 'batch_remove_silence', { inputDir: dir }));
    // Results of the first run are not inputs, and the inputs whose result exists are left alone.
    expect(again).toMatchObject({ total: 3, done: 0, failed: 1, skipped: 2 });
    expect(await Promise.all(['01-intro.trimmed.wav', '02-main.trimmed.wav'].map((name) => sha256(join(dir, name))))).toEqual(hashes);
  });

  it('takes an explicit list and a separate output folder', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const out = join(dir, 'cleaned');
    const a = await writeWav(join(dir, 'a.wav'), talk());
    const b = await writeWav(join(dir, 'b.wav'), talk());
    const result = data(await call(client, 'batch_remove_silence', { inputPaths: [a, b], outputDir: out }));
    expect(result).toMatchObject({ total: 2, done: 2 });
    expect(await listAll(out)).toEqual(['a.trimmed.wav', 'b.trimmed.wav']);
    expect(await listAll(dir)).toEqual(['a.wav', 'b.wav', 'cleaned']);
  });

  it('stops at the first failure when continueOnError is false', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    await writeFile(join(dir, '01-broken.wav'), 'not audio');
    await writeWav(join(dir, '02-fine.wav'), talk());
    const result = data(await call(client, 'batch_remove_silence', { inputDir: dir, continueOnError: false }));
    expect(result).toMatchObject({ failed: 1, done: 0, stoppedBecause: 'error' });
    expect(await exists(join(dir, '02-fine.trimmed.wav'))).toBe(false);
  });

  it('needs exactly one of inputPaths and inputDir', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const a = await writeWav(join(dir, 'a.wav'), talk());
    expect(errorText(await call(client, 'batch_remove_silence', {}))).toMatch(/^invalid-argument: /);
    expect(errorText(await call(client, 'batch_remove_silence', { inputPaths: [a], inputDir: dir }))).toMatch(/^invalid-argument: /);
  });

  it('says so when the folder holds nothing to process', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    await writeFile(join(dir, 'readme.txt'), 'hi');
    expect(errorText(await call(client, 'batch_remove_silence', { inputDir: dir }))).toMatch(/^input-not-found: /);
  });
});

describe('progress, cancellation and shutdown', () => {
  it('reports progress that only moves forward, when the caller asks for it', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const input = await writeWav(join(dir, 'long.wav'), longRecording(40));
    const seen: { progress: number; total?: number | undefined; message?: string | undefined }[] = [];
    const result = (await client.callTool({ name: 'analyze_silence', arguments: { inputPath: input, mode: 'vad' } }, undefined, {
      onprogress: (progress) => seen.push(progress),
    })) as CallToolResult;
    data(result);
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.map((entry) => entry.progress)).toEqual([...seen.map((entry) => entry.progress)].sort((a, b) => a - b));
    expect(new Set(seen.map((entry) => entry.progress)).size).toBe(seen.length);
    expect(seen.every((entry) => entry.total === 1000 && (entry.message?.length ?? 0) > 0)).toBe(true);
    expect(seen.at(-1)!.progress).toBeLessThanOrEqual(1000);
  });

  it('sends no progress notifications to a caller that did not ask', async () => {
    const { app, client } = await connect();
    const dir = await tmp.make();
    const input = await writeWav(join(dir, 'long.wav'), longRecording(20));
    let notifications = 0;
    client.fallbackNotificationHandler = async () => {
      notifications += 1;
    };
    data(await call(client, 'analyze_silence', { inputPath: input, mode: 'vad' }));
    await app.idle();
    expect(notifications).toBe(0);
  });

  it('stops when the host cancels the request, and leaves no output and no temporary file', async () => {
    const dir = await tmp.make();
    const scratch = await tmp.scratch(); // from here on, new temporary folders land inside `scratch`
    const { app, client } = await connect();
    const input = await writeWav(join(dir, 'long.wav'), longRecording(240));
    const controller = new AbortController();
    const started = Date.now();
    const pending = client.callTool({ name: 'remove_silence', arguments: { inputPath: input, mode: 'vad' } }, undefined, {
      signal: controller.signal,
      onprogress: (progress) => {
        // Somewhere in the middle of voice detection.
        if (progress.progress >= 300) controller.abort();
      },
    });
    await expect(pending).rejects.toBeDefined();
    await app.idle();
    // Cancelled long before a full run (about three seconds on this clip) could have finished.
    expect(Date.now() - started).toBeLessThan(2500);
    expect(await listAll(dir)).toEqual(['long.wav']);
    expect(await listAll(scratch)).toEqual([]);
    expect(liveTempCount()).toBe(0);

    // The server is still healthy afterwards.
    const small = await writeWav(join(dir, 'small.wav'), talk());
    data(await call(client, 'analyze_silence', { inputPath: small }));
  });

  it('answers "cancelled" and cleans up when the server itself is shutting down', async () => {
    const dir = await tmp.make();
    const scratch = await tmp.scratch();
    const { app, client } = await connect();
    const input = await writeWav(join(dir, 'long.wav'), longRecording(240));
    const pending = client.callTool({ name: 'remove_silence', arguments: { inputPath: input, mode: 'vad' } }, undefined, {
      onprogress: (progress) => progress.progress >= 300 && app.shutdown(),
    });
    const message = errorText((await pending) as CallToolResult);
    expect(message).toMatch(/^cancelled: /);
    expect(await listAll(dir)).toEqual(['long.wav']);
    expect(await listAll(scratch)).toEqual([]);
  });

  it('works through calls made at the same time one after the other, so two recordings never sit in memory together', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const slow = await writeWav(join(dir, 'slow.wav'), longRecording(60));
    const quick = await writeWav(join(dir, 'quick.wav'), talk());
    const finished: string[] = [];
    const [a, b] = await Promise.all([
      call(client, 'analyze_silence', { inputPath: slow, mode: 'vad' }).then((result) => (finished.push('slow'), result)),
      call(client, 'analyze_silence', { inputPath: quick }).then((result) => (finished.push('quick'), result)),
    ]);
    data(a);
    data(b);
    // The quick file was asked for second, so it waited: without the queue it would have finished first.
    expect(finished).toEqual(['slow', 'quick']);
  });

  it('keeps answering other calls while a long one is running', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const slow = await writeWav(join(dir, 'slow.wav'), longRecording(60));
    const running = call(client, 'analyze_silence', { inputPath: slow, mode: 'vad' });
    // list_presets does not wait for the queue.
    const presets = await call(client, 'list_presets');
    expect(data(presets).presets).toHaveLength(3);
    data(await running);
  });
});

describe('what the files look like afterwards', () => {
  it('leaves nothing but the finished result after a normal run', async () => {
    const dir = await tmp.make();
    const scratch = await tmp.scratch();
    const { client } = await connect();
    const input = await writeWav(join(dir, 'episode.wav'), talk());
    data(await call(client, 'remove_silence', { inputPath: input, edlPath: join(dir, 'cuts.json') }));
    expect(await listAll(dir)).toEqual(['cuts.json', 'episode.trimmed.wav', 'episode.wav']);
    expect(await listAll(scratch)).toEqual([]);
  });

  it('does not create the output folder when no file could be written', async () => {
    const { client } = await connect();
    const dir = await tmp.make();
    const out = join(dir, 'not-created');
    const result = data(await call(client, 'batch_remove_silence', { inputPaths: [join(dir, 'missing.wav')], outputDir: out }));
    expect(result).toMatchObject({ total: 1, done: 0, failed: 1 });
    expect(result.files[0].error.code).toBe('input-not-found');
    expect(await exists(out)).toBe(false);
  });
});
