import { existsSync, rmSync } from 'node:fs';
import { link, mkdir, readFile, symlink, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PcmSource } from '@/core/audio';
import { EngineError } from '@/engine/errors';
import { analyzeFile, batchRemoveSilence, listBatchInputs, removeSilenceFile, type RemoveResult } from '@/engine/jobs';
import type { ProgressEvent } from '@/engine/context';
import { liveTempCount } from '@/engine/paths';
import { probeWavFile, readWavFile } from '@/engine/wav-file';
import { listAll, sha256, useTempDirs } from '../../helpers/env';
import { buildMono, dbToAmp, stereoFrom } from '../../helpers/signals';
import { encodeWav, writeWav, type WavSpec } from '../../helpers/wavfile';

const tmp = useTempDirs();
const posix = process.platform !== 'win32';
const GIB = 1024 ** 3;

/** 3.5 s: tone, a 1.5 s pause, tone. With the default preset exactly one cut of about 1.2 s is expected. */
const talk = (sampleRate = 16000): PcmSource =>
  buildMono(sampleRate, [
    { kind: 'tone', seconds: 1 },
    { kind: 'silence', seconds: 1.5 },
    { kind: 'tone', seconds: 1 },
  ]);

/** 6.5 s with two pauses (1.5 s and 2 s). */
const twoPauses = (sampleRate = 16000): PcmSource =>
  buildMono(sampleRate, [
    { kind: 'tone', seconds: 1 },
    { kind: 'silence', seconds: 1.5 },
    { kind: 'tone', seconds: 1 },
    { kind: 'silence', seconds: 2 },
    { kind: 'tone', seconds: 1 },
  ]);

/** 7.5 s with one 1.5 s pause: about 16 % goes, nothing unusual. */
const longTalk = (): PcmSource =>
  buildMono(16000, [
    { kind: 'tone', seconds: 3 },
    { kind: 'silence', seconds: 1.5 },
    { kind: 'tone', seconds: 3 },
  ]);

/** 12 s of which 10 are silence: far more than 40 % would go. */
const mostlyPause = (): PcmSource =>
  buildMono(16000, [
    { kind: 'tone', seconds: 1 },
    { kind: 'silence', seconds: 10 },
    { kind: 'tone', seconds: 1 },
  ]);

const toStereo = (mono: PcmSource): PcmSource =>
  stereoFrom(
    mono.channels[0]!,
    mono.channels[0]!.map((x) => x * 0.5),
    mono.sampleRate,
  );

async function failure(promise: Promise<unknown>): Promise<EngineError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    return error as EngineError;
  }
  throw new Error('expected a failure');
}

/** Reads a WAV the engine wrote, back into planar float. */
async function readBack(path: string): Promise<{ sampleRate: number; channels: Float32Array[]; frames: number }> {
  const info = await probeWavFile(path);
  if (!info) throw new Error('not a WAV file');
  return readWavFile(path, info, { maxMemoryBytes: 4 * GIB });
}

// `| 0` also turns -0 into 0, which `toBe` would otherwise tell apart.
const int16 = (x: number): number => Math.max(-32768, Math.min(32767, Math.round(x * 32768))) | 0;

const withoutTimings = <T extends { timings?: unknown }>(result: T): Omit<T, 'timings'> => {
  const { timings: _timings, ...rest } = result;
  return rest;
};

describe('analyzeFile', () => {
  it('describes the file and what would happen to it, and changes nothing on disk', async () => {
    const dir = await tmp.make();
    const path = await writeWav(join(dir, 'talk.wav'), talk());
    const before = { files: await listAll(dir), hash: await sha256(path) };

    const result = await analyzeFile({ inputPath: path });

    expect(result.input).toMatchObject({ path, container: 'wav', codec: 'pcm_s16le', decoder: 'native', sampleRate: 16000, channels: 1, sourceChannels: 1, durationSeconds: 3.5 });
    expect(result.settings).toMatchObject({
      preset: 'natural-podcast',
      mode: 'threshold',
      operation: 'shorten',
      thresholdDbfs: -40,
      minSilenceMs: 700,
      retainedPauseMs: 300,
      effectiveRetainedPauseMs: 300,
      vadSensitivity: null,
    });
    expect(result.thresholdDbUsed).toBe(-40);
    expect(result.result).toMatchObject({ originalSeconds: 3.5, cutCount: 1 });
    expect(result.result.removedSeconds).toBeGreaterThan(1.1);
    expect(result.result.removedSeconds).toBeLessThan(1.25);
    expect(result.result.resultSeconds).toBeCloseTo(3.5 - result.result.removedSeconds, 3);
    expect(result.cuts).toMatchObject({ total: 1, shown: 1 });
    const cut = result.cuts.items[0]!;
    expect(cut.position).toBe('inside');
    expect(cut.startSeconds).toBeGreaterThan(1.1);
    expect(cut.endSeconds).toBeLessThan(2.4);
    expect(cut.durationSeconds).toBeCloseTo(cut.endSeconds - cut.startSeconds, 3);
    expect(result.needsReview).toBe(false);
    expect(result.reviewReason).toBeNull();
    expect(result.reviewAdvice).toBeNull();
    expect(result.warnings).toEqual([]);
    expect(result.summary).toMatch(/^1\.2 s of 3\.5 s \(3\d\.\d%\) would be removed in 1 cut \(volume threshold -40 dBFS\)\.$/);
    expect(result.timings.writeMs).toBeNull();
    expect(result.edl).toBeUndefined();

    expect(await listAll(dir)).toEqual(before.files);
    expect(await sha256(path)).toBe(before.hash);
  });

  it('gives the same answer every time', async () => {
    const dir = await tmp.make();
    const path = await writeWav(join(dir, 'talk.wav'), twoPauses());
    const first = await analyzeFile({ inputPath: path });
    const second = await analyzeFile({ inputPath: path });
    expect(withoutTimings(second)).toEqual(withoutTimings(first));
  });

  it('takes settings from a preset and from explicit overrides', async () => {
    const dir = await tmp.make();
    const path = await writeWav(join(dir, 'talk.wav'), twoPauses());
    const tight = await analyzeFile({ inputPath: path, preset: 'tight-narration' });
    expect(tight.settings).toMatchObject({ preset: 'tight-narration', thresholdDbfs: -35, minSilenceMs: 350, retainedPauseMs: 160 });
    expect(tight.result.cutCount).toBe(2);

    const gentle = await analyzeFile({ inputPath: path, preset: 'gentle-interview', minSilenceMs: 1800 });
    expect(gentle.settings).toMatchObject({ basePreset: 'gentle-interview', preset: 'custom', minSilenceMs: 1800 });
    expect(gentle.result.cutCount).toBe(1); // only the 2 s pause is long enough
  });

  it('removes the pauses completely with the operation "remove"', async () => {
    const dir = await tmp.make();
    const path = await writeWav(join(dir, 'talk.wav'), talk());
    const shorten = await analyzeFile({ inputPath: path, operation: 'shorten' });
    const remove = await analyzeFile({ inputPath: path, operation: 'remove', paddingMs: 0 });
    expect(remove.result.removedSeconds).toBeGreaterThan(shorten.result.removedSeconds);
    expect(remove.result.removedSeconds).toBeGreaterThan(1.45);
  });

  it('trims only the start and the end with "trim-ends"', async () => {
    const dir = await tmp.make();
    const source = buildMono(16000, [
      { kind: 'silence', seconds: 2 },
      { kind: 'tone', seconds: 1 },
      { kind: 'silence', seconds: 1.5 },
      { kind: 'tone', seconds: 1 },
      { kind: 'silence', seconds: 2 },
    ]);
    const path = await writeWav(join(dir, 'ends.wav'), source);
    const result = await analyzeFile({ inputPath: path, operation: 'trim-ends' });
    expect(result.cuts.items.map((cut) => cut.position)).toEqual(['start', 'end']);
    expect(result.settings.operation).toBe('trim-ends');
  });

  it('lists the first maxCuts cuts in time order but counts all of them', async () => {
    const dir = await tmp.make();
    const path = await writeWav(join(dir, 'talk.wav'), twoPauses());
    const all = await analyzeFile({ inputPath: path });
    expect(all.cuts).toMatchObject({ total: 2, shown: 2 });
    const one = await analyzeFile({ inputPath: path, maxCuts: 1 });
    expect(one.cuts).toMatchObject({ total: 2, shown: 1 });
    expect(one.cuts.items[0]).toEqual(all.cuts.items[0]);
    expect(all.cuts.items[0]!.startSeconds).toBeLessThan(all.cuts.items[1]!.startSeconds);
    expect((await analyzeFile({ inputPath: path, maxCuts: 0 })).cuts).toEqual({ total: 2, shown: 0, items: [] });
  });

  it('asks for a review when most of the recording would go, and points at the browser app', async () => {
    const dir = await tmp.make();
    const path = await writeWav(join(dir, 'pauses.wav'), mostlyPause());
    const result = await analyzeFile({ inputPath: path });
    expect(result.result.removedPercent).toBeGreaterThan(40);
    expect(result.needsReview).toBe(true);
    expect(result.reviewReason).toBe('high-removal');
    expect(result.reviewAdvice).toMatch(/is a lot for speech/);
    expect(result.reviewAdvice).toContain('https://mediawisp.com/');
  });

  it('says plainly when there is nothing to cut', async () => {
    const dir = await tmp.make();
    const source = buildMono(16000, [
      { kind: 'tone', seconds: 1 },
      { kind: 'silence', seconds: 0.3 },
      { kind: 'tone', seconds: 1 },
    ]);
    const result = await analyzeFile({ inputPath: await writeWav(join(dir, 'short-pause.wav'), source) });
    expect(result.result.cutCount).toBe(0);
    expect(result.warnings).toEqual(['No pause of at least 700 ms was found, so nothing would be removed.']);
  });

  it('suggests what to try when the pauses are noisy, and the suggestion works', async () => {
    const dir = await tmp.make();
    // Pauses that are not silent: room noise at about -36 dBFS, louder than the default -40 dBFS threshold.
    const noisy = buildMono(16000, [
      { kind: 'tone', seconds: 1 },
      { kind: 'noise', seconds: 1.5, amp: dbToAmp(-36) },
      { kind: 'tone', seconds: 1 },
      { kind: 'noise', seconds: 1.5, amp: dbToAmp(-36), seed: 9 },
      { kind: 'tone', seconds: 1 },
    ]);
    const path = await writeWav(join(dir, 'noisy.wav'), noisy);

    const first = await analyzeFile({ inputPath: path });
    expect(first.result.cutCount).toBe(0);
    expect(first.warnings[0]).toBe('No pause of at least 700 ms was found, so nothing would be removed.');
    const advice = first.warnings[1]!;
    expect(advice).toMatch(/quietest 10% of this recording is at about -3\d(\.\d)? dBFS, louder than the -40 dBFS threshold/);
    expect(advice).toContain('mode "auto-noise-floor" or "vad"');
    const suggested = Number(/raise thresholdDbfs to about (-?\d+(\.\d)?)\./.exec(advice)![1]);
    expect(suggested).toBeGreaterThanOrEqual(-70);
    expect(suggested).toBeLessThanOrEqual(-15);

    // Following either piece of advice does find the pauses.
    expect((await analyzeFile({ inputPath: path, thresholdDbfs: suggested })).result.cutCount).toBe(2);
    expect((await analyzeFile({ inputPath: path, mode: 'auto-noise-floor' })).result.cutCount).toBe(2);
  });

  it('does not give that advice when the pauses are simply too short, or in the other modes', async () => {
    const dir = await tmp.make();
    const short = buildMono(16000, [
      { kind: 'tone', seconds: 1 },
      { kind: 'silence', seconds: 0.3 },
      { kind: 'tone', seconds: 1 },
    ]);
    const quiet = await analyzeFile({ inputPath: await writeWav(join(dir, 'short.wav'), short) });
    expect(quiet.warnings).toHaveLength(1);

    const noisy = buildMono(16000, [
      { kind: 'tone', seconds: 1 },
      { kind: 'noise', seconds: 0.5, amp: dbToAmp(-36) },
      { kind: 'tone', seconds: 1 },
    ]);
    const vad = await analyzeFile({ inputPath: await writeWav(join(dir, 'noisy.wav'), noisy), mode: 'vad' });
    expect(vad.warnings.some((warning) => warning.includes('quietest 10%'))).toBe(false);
  });

  it('warns when a WAV is shorter than its header says (a cut-off copy)', async () => {
    const dir = await tmp.make();
    const path = await writeWav(join(dir, 'cut.wav'), talk());
    await truncate(path, 44 + 16000 * 2 * 2); // two of the 3.5 seconds
    const result = await analyzeFile({ inputPath: path });
    expect(result.input.durationSeconds).toBe(2);
    expect(result.warnings).toEqual([
      'The WAV header promises 3.5 s of audio but the file only holds 2 s: it looks cut off (an unfinished copy or download?), so only what is there is processed.',
    ]);
  });

  it('flags a recording that is silent from start to end', async () => {
    const dir = await tmp.make();
    const path = await writeWav(join(dir, 'silent.wav'), buildMono(16000, [{ kind: 'silence', seconds: 5 }]));
    const result = await analyzeFile({ inputPath: path });
    expect(result.result.cutCount).toBe(0);
    expect(result.warnings[0]).toMatch(/whole recording is below the threshold/);
  });

  it('adds a note when settings interact, instead of silently doing something else', async () => {
    const dir = await tmp.make();
    const path = await writeWav(join(dir, 'talk.wav'), talk());
    const result = await analyzeFile({ inputPath: path, retainedPauseMs: 50 });
    expect(result.warnings).toContain('retainedPauseMs 50 is below twice paddingMs (80), so 160 ms are kept in every shortened pause.');
    expect(result.settings).toMatchObject({ retainedPauseMs: 50, effectiveRetainedPauseMs: 160 });
  });

  it('runs in every detection mode, voice detection included, and reports what each one did', async () => {
    const dir = await tmp.make();
    const path = await writeWav(join(dir, 'talk.wav'), talk());
    const threshold = await analyzeFile({ inputPath: path, mode: 'threshold' });
    expect(threshold.speechPercent).toBeNull();
    expect(threshold.noiseFloor.usedForDetection).toBe(false);

    const auto = await analyzeFile({ inputPath: path, mode: 'auto-noise-floor' });
    expect(auto.settings).toMatchObject({ mode: 'auto-noise-floor', thresholdDbfs: null });
    expect(auto.noiseFloor.usedForDetection).toBe(true);
    expect(auto.thresholdDbUsed).toBe(auto.noiseFloor.suggestedThresholdDbfs);

    const vad = await analyzeFile({ inputPath: path, mode: 'vad', vadSensitivity: 0.7 });
    expect(vad.settings).toMatchObject({ mode: 'vad', thresholdDbfs: null, vadSensitivity: 0.7 });
    expect(vad.thresholdDbUsed).toBeNull();
    expect(typeof vad.speechPercent).toBe('number');
    expect(vad.summary).toMatch(/\(voice detection\)\.$/);
  });

  describe('the edit decision list', () => {
    it('comes back inline as JSON without the file name by default', async () => {
      const dir = await tmp.make();
      const path = await writeWav(join(dir, 'private name.wav'), talk());
      const result = await analyzeFile({ inputPath: path, edlFormat: 'json' });
      expect(result.edl?.format).toBe('json');
      const edl = JSON.parse(result.edl!.content) as { removeRanges: unknown[]; sourceFileName?: string; timebase: { sampleRate: number } };
      expect(edl.removeRanges).toHaveLength(1);
      expect(edl.timebase.sampleRate).toBe(16000);
      expect(edl.sourceFileName).toBeUndefined();
      expect(result.edl!.content).not.toContain('private name');
      expect(result.edl!.content).not.toContain(dir);
    });

    it('names the file (never the folder) only when asked', async () => {
      const dir = await tmp.make();
      const path = await writeWav(join(dir, 'private name.wav'), talk());
      const result = await analyzeFile({ inputPath: path, edlFormat: 'json', includeFileName: true });
      expect((JSON.parse(result.edl!.content) as { sourceFileName: string }).sourceFileName).toBe('private name.wav');
      expect(result.edl!.content).not.toContain(dir);
    });

    it('can be CSV', async () => {
      const dir = await tmp.make();
      const path = await writeWav(join(dir, 'talk.wav'), twoPauses());
      const result = await analyzeFile({ inputPath: path, edlFormat: 'csv' });
      expect(result.edl?.format).toBe('csv');
      const lines = result.edl!.content.trim().split('\n');
      expect(lines[0]).toBe('index,start_frame,end_frame,start_seconds,end_seconds,duration_seconds,sample_rate');
      expect(lines).toHaveLength(1 + 2);
    });

    describe('written to a file (the command line; the MCP tool is read-only and does not offer it)', () => {
      it('goes to the file instead of coming back inline, in the format of its extension', async () => {
        const dir = await tmp.make();
        const path = await writeWav(join(dir, 'talk.wav'), twoPauses());
        const json = await analyzeFile({ inputPath: path, edlPath: join(dir, 'cuts.json') });
        expect(json.edlPath).toBe(join(dir, 'cuts.json'));
        expect(json.edl).toBeUndefined();
        expect((JSON.parse(await readFile(join(dir, 'cuts.json'), 'utf8')) as { removeRanges: unknown[] }).removeRanges).toHaveLength(2);

        const csv = await analyzeFile({ inputPath: path, edlPath: join(dir, 'cuts.csv') });
        expect(csv.edlPath).toBe(join(dir, 'cuts.csv'));
        expect((await readFile(join(dir, 'cuts.csv'), 'utf8')).split('\n')[0]).toBe('index,start_frame,end_frame,start_seconds,end_seconds,duration_seconds,sample_rate');
        expect(await listAll(dir)).toEqual(['cuts.csv', 'cuts.json', 'talk.wav']);
      });

      it('takes the format from edlFormat when the file name does not say', async () => {
        const dir = await tmp.make();
        const path = await writeWav(join(dir, 'talk.wav'), talk());
        await analyzeFile({ inputPath: path, edlPath: join(dir, 'cuts.txt'), edlFormat: 'csv' });
        expect(await readFile(join(dir, 'cuts.txt'), 'utf8').then((text) => text.split('\n')[0])).toBe(
          'index,start_frame,end_frame,start_seconds,end_seconds,duration_seconds,sample_rate',
        );
        expect((await failure(analyzeFile({ inputPath: path, edlPath: join(dir, 'cuts.txt') }))).code).toBe('invalid-argument');
      });

      it('is written in full however long it is, where an inline one would be cut short', async () => {
        const dir = await tmp.make();
        // 1500 pauses: the list is far beyond what is returned inline.
        const pieces = Array.from({ length: 1500 }, () => [
          { kind: 'tone' as const, seconds: 0.2 },
          { kind: 'silence' as const, seconds: 0.9 },
        ]).flat();
        const path = await writeWav(join(dir, 'many.wav'), buildMono(8000, pieces));
        const inline = await analyzeFile({ inputPath: path, edlFormat: 'json' });
        expect(inline.edl).toBeUndefined();
        expect(inline.warnings.join(' ')).toMatch(/too large to return inline/);

        const written = await analyzeFile({ inputPath: path, edlPath: join(dir, 'many.cuts.json') });
        expect(written.warnings).toEqual([]);
        const edl = JSON.parse(await readFile(join(dir, 'many.cuts.json'), 'utf8')) as { removeRanges: unknown[] };
        expect(edl.removeRanges).toHaveLength(written.result.cutCount);
        expect(edl.removeRanges.length).toBeGreaterThan(1400);
      });

      it('never replaces an existing file, unless told to, and never the input', async () => {
        const dir = await tmp.make();
        const path = await writeWav(join(dir, 'talk.wav'), talk());
        const edlPath = join(dir, 'cuts.json');
        await writeFile(edlPath, 'precious');
        expect((await failure(analyzeFile({ inputPath: path, edlPath }))).code).toBe('output-exists');
        expect(await readFile(edlPath, 'utf8')).toBe('precious');

        await analyzeFile({ inputPath: path, edlPath, overwrite: true });
        expect(await readFile(edlPath, 'utf8')).toContain('removeRanges');

        const before = await sha256(path);
        expect((await failure(analyzeFile({ inputPath: path, edlPath: path, edlFormat: 'json', overwrite: true }))).code).toBe('output-is-input');
        expect(await sha256(path)).toBe(before);
      });

      it('fails before the analysis when the file already exists, and leaves nothing behind when the analysis fails', async () => {
        const dir = await tmp.make();
        const edlPath = join(dir, 'cuts.json');
        const bad = join(dir, 'not-audio.wav');
        await writeFile(bad, 'this is not audio at all');
        expect((await failure(analyzeFile({ inputPath: bad, edlPath }))).code).toMatch(/invalid-audio|unsupported-format/);
        expect(await listAll(dir)).toEqual(['not-audio.wav']);
      });
    });
  });

  describe('arguments and inputs', () => {
    it('checks the settings before touching the file', async () => {
      const dir = await tmp.make();
      const missing = join(dir, 'does-not-exist.wav');
      const error = await failure(analyzeFile({ inputPath: missing, thresholdDbfs: -90 }));
      expect(error.code).toBe('invalid-argument');
      expect(error.message).toBe('thresholdDbfs must be between -70 and -15 dBFS (got -90).');
      expect((await failure(analyzeFile({ inputPath: missing, maxCuts: 501 }))).message).toMatch(/maxCuts must be a whole number between 0 and 500/);
      expect((await failure(analyzeFile({ inputPath: missing, maxCuts: 1.5 }))).code).toBe('invalid-argument');
      expect((await failure(analyzeFile({ inputPath: missing, edlFormat: 'xml' as never }))).message).toMatch(/edlFormat must be "json" or "csv"/);
    });

    it('reports a missing file, a folder, an empty file and a URL clearly', async () => {
      const dir = await tmp.make();
      await writeFile(join(dir, 'empty.wav'), '');
      expect((await failure(analyzeFile({ inputPath: join(dir, 'nope.wav') }))).code).toBe('input-not-found');
      expect((await failure(analyzeFile({ inputPath: dir }))).code).toBe('input-not-a-file');
      expect((await failure(analyzeFile({ inputPath: join(dir, 'empty.wav') }))).code).toBe('input-empty');
      expect((await failure(analyzeFile({ inputPath: 'https://example.com/a.wav' }))).code).toBe('invalid-argument');
      expect((await failure(analyzeFile({ inputPath: '' }))).code).toBe('invalid-argument');
    });

    it('refuses a WAV with a header and no audio', async () => {
      const dir = await tmp.make();
      await writeFile(join(dir, 'hollow.wav'), encodeWav({ sampleRate: 16000, channels: [new Float32Array(0)], frames: 0 }));
      expect((await failure(analyzeFile({ inputPath: join(dir, 'hollow.wav') }))).code).toBe('invalid-audio');
    });

    it('reads WAV in every common sample format and says which it was', async () => {
      const dir = await tmp.make();
      const cases: [string, WavSpec, string][] = [
        ['u8', { bits: 8 }, 'pcm_u8'],
        ['s16', { bits: 16 }, 'pcm_s16le'],
        ['s24', { bits: 24 }, 'pcm_s24le'],
        ['s32', { bits: 32 }, 'pcm_s32le'],
        ['f32', { bits: 32, float: true }, 'pcm_f32le'],
        ['f64', { bits: 64, float: true }, 'pcm_f64le'],
        ['x24', { bits: 24, extensible: true }, 'pcm_s24le'],
      ];
      for (const [name, spec, codec] of cases) {
        const result = await analyzeFile({ inputPath: await writeWav(join(dir, `${name}.wav`), talk(), spec) });
        expect(result.input.codec).toBe(codec);
        expect(result.input.decoder).toBe('native');
        expect(result.result.cutCount, name).toBe(1);
      }
    });

    it('refuses a recording that would not fit the memory limit, before reading it', async () => {
      const dir = await tmp.make();
      const path = await writeWav(join(dir, 'long.wav'), buildMono(44100, [{ kind: 'tone', seconds: 30 }]));
      const error = await failure(analyzeFile({ inputPath: path }, { maxMemoryBytes: 64 * 1024 * 1024 }));
      expect(error.code).toBe('too-large');
      expect(error.message).toMatch(/needs about \d+ MB of memory/);
    });
  });

  it('reports progress: reading, then detecting, each from 0 to 1', async () => {
    const dir = await tmp.make();
    const path = await writeWav(join(dir, 'talk.wav'), twoPauses());
    const events: ProgressEvent[] = [];
    await analyzeFile({ inputPath: path }, { onProgress: (event) => events.push(event) });
    const stages = events.map((event) => event.stage);
    expect(stages[0]).toBe('reading');
    expect(stages.at(-1)).toBe('detecting');
    expect([...new Set(stages)]).toEqual(['reading', 'detecting']);
    for (const stage of ['reading', 'detecting'] as const) {
      const fractions = events.filter((event) => event.stage === stage).map((event) => event.fraction!);
      expect(fractions.at(-1)).toBe(1);
      expect([...fractions].sort((a, b) => a - b)).toEqual(fractions);
      expect(Math.min(...fractions)).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('removeSilenceFile', () => {
  it('writes "<name>.trimmed.wav" next to the input, with the planned length, and leaves the input alone', async () => {
    const dir = await tmp.make();
    const path = await writeWav(join(dir, 'talk.wav'), talk());
    const hash = await sha256(path);

    const result = await removeSilenceFile({ inputPath: path });

    const out = join(dir, 'talk.trimmed.wav');
    expect(result.outputPath).toBe(out);
    expect(result.dryRun).toBe(false);
    expect(result.wouldWritePath).toBeNull();
    expect(result.outputFormat).toBe('wav');
    expect(result.clippedSamples).toBe(0);
    expect(result.summary).toMatch(
      new RegExp(`^Wrote ${out.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: 2\\.\\d s from 3\\.5 s \\(3\\d\\.\\d% removed in 1 cut, volume threshold -40 dBFS\\)\\.$`),
    );
    expect(await listAll(dir)).toEqual(['talk.trimmed.wav', 'talk.wav']);
    expect(await sha256(path)).toBe(hash);

    const written = await readBack(out);
    expect(written.sampleRate).toBe(16000);
    expect(written.channels).toHaveLength(1);
    expect(written.frames / 16000).toBeCloseTo(result.result.resultSeconds, 3);
    expect(result.outputBytes).toBe(44 + written.frames * 2);
    expect(result.timings.writeMs).not.toBeNull();
  });

  it('passes the audio it keeps through bit for bit (16-bit source, no resampling, no dither)', async () => {
    const dir = await tmp.make();
    const source = toStereo(talk(44100));
    const path = await writeWav(join(dir, 'talk.wav'), source);
    const result = await removeSilenceFile({ inputPath: path });
    const written = await readBack(result.outputPath!);

    expect(written.channels).toHaveLength(2);
    expect(written.sampleRate).toBe(44100);
    // Everything before the cut (the first second, well clear of the fade at the junction) is untouched.
    const untouched = Math.round(44100 * 1.05);
    for (const channel of [0, 1]) {
      for (let i = 0; i < untouched; i += 1) {
        expect(int16(written.channels[channel]![i]!)).toBe(int16(source.channels[channel]![i]!));
      }
    }
    // And so is the tail after the cut.
    const tail = Math.round(44100 * 0.9);
    for (let i = 1; i <= tail; i += 1) {
      expect(int16(written.channels[0]![written.frames - i]!)).toBe(int16(source.channels[0]![source.frames - i]!));
    }
  });

  it('keeps mono as mono and stereo as stereo, at the source sample rate', async () => {
    const dir = await tmp.make();
    for (const [name, source] of [
      ['mono', talk(22050)],
      ['stereo', toStereo(talk(32000))],
    ] as const) {
      const result = await removeSilenceFile({ inputPath: await writeWav(join(dir, `${name}.wav`), source) });
      const written = await readBack(result.outputPath!);
      expect(written.channels).toHaveLength(source.channels.length);
      expect(written.sampleRate).toBe(source.sampleRate);
    }
  });

  it('turns 24-bit and float sources into 16-bit WAV (with dither), the same as the web app', async () => {
    const dir = await tmp.make();
    for (const [name, spec] of [
      ['s24', { bits: 24 }],
      ['f32', { bits: 32, float: true }],
    ] as const) {
      const result = await removeSilenceFile({ inputPath: await writeWav(join(dir, `${name}.wav`), talk(), spec) });
      const info = await probeWavFile(result.outputPath!);
      expect(info).toMatchObject({ bitsPerSample: 16, formatTag: 1, channels: 1, sampleRate: 16000 });
    }
  });

  it('shortens pauses to the preset length: kept audio plus the retained pause', async () => {
    const dir = await tmp.make();
    const result = await removeSilenceFile({ inputPath: await writeWav(join(dir, 'talk.wav'), talk()) });
    // 1 s + 1 s of tone, and about 0.3 s of the pause left between them.
    expect(result.result.resultSeconds).toBeGreaterThan(2.25);
    expect(result.result.resultSeconds).toBeLessThan(2.4);
  });

  describe('never destroys anything', () => {
    it('refuses to replace an existing result, and the existing file stays exactly as it was', async () => {
      const dir = await tmp.make();
      const path = await writeWav(join(dir, 'talk.wav'), talk());
      await removeSilenceFile({ inputPath: path });
      const out = join(dir, 'talk.trimmed.wav');
      const hash = await sha256(out);
      const before = await listAll(dir);

      const error = await failure(removeSilenceFile({ inputPath: path }));
      expect(error.code).toBe('output-exists');
      expect(error.hint).toMatch(/Choose another outputPath/);
      expect(await sha256(out)).toBe(hash);
      expect(await listAll(dir)).toEqual(before); // and no part file either

      const other = await removeSilenceFile({ inputPath: path, outputPath: join(dir, 'second.wav') });
      expect(existsSync(other.outputPath!)).toBe(true);
    });

    it('refuses an existing result without doing the work first (fast)', async () => {
      const dir = await tmp.make();
      const path = await writeWav(join(dir, 'talk.wav'), talk());
      await writeFile(join(dir, 'taken.wav'), 'mine');
      const events: ProgressEvent[] = [];
      const error = await failure(removeSilenceFile({ inputPath: path, outputPath: join(dir, 'taken.wav') }, { onProgress: (event) => events.push(event) }));
      expect(error.code).toBe('output-exists');
      expect(events).toEqual([]);
      expect(await readFile(join(dir, 'taken.wav'), 'utf8')).toBe('mine');
    });

    it('never writes onto the input, whichever way it is named, even when overwriting is allowed', async () => {
      const dir = await tmp.make();
      const path = await writeWav(join(dir, 'talk.wav'), talk());
      const hash = await sha256(path);
      const attempts = [path, join(dir, 'sub', '..', 'talk.wav')];
      if (posix) {
        await symlink(path, join(dir, 'sym.wav'));
        await link(path, join(dir, 'hard.wav'));
        attempts.push(join(dir, 'sym.wav'), join(dir, 'hard.wav'));
      }
      for (const outputPath of attempts) {
        for (const overwrite of [false, true]) {
          const error = await failure(removeSilenceFile({ inputPath: path, outputPath, overwrite }));
          expect(error.code, `${outputPath} overwrite=${overwrite}`).toBe('output-is-input');
        }
      }
      expect(await sha256(path)).toBe(hash);
      expect(posix ? await listAll(dir) : ['hard.wav']).toEqual(posix ? ['hard.wav', 'sym.wav', 'talk.wav'] : ['hard.wav']);
    });

    it('replaces an existing result only when overwrite is set (the CLI --force)', async () => {
      const dir = await tmp.make();
      const path = await writeWav(join(dir, 'talk.wav'), talk());
      await writeFile(join(dir, 'out.wav'), 'old');
      const result = await removeSilenceFile({ inputPath: path, outputPath: join(dir, 'out.wav'), overwrite: true });
      expect(result.outputBytes).toBeGreaterThan(1000);
      expect((await readBack(join(dir, 'out.wav'))).frames).toBeGreaterThan(30000);
      expect(await listAll(dir)).toEqual(['out.wav', 'talk.wav']);
    });

    it.skipIf(!posix)('does not write through a symlink sitting at the output name', async () => {
      const dir = await tmp.make();
      const elsewhere = await tmp.make();
      const path = await writeWav(join(dir, 'talk.wav'), talk());
      await symlink(join(elsewhere, 'victim.wav'), join(dir, 'out.wav'));
      expect((await failure(removeSilenceFile({ inputPath: path, outputPath: join(dir, 'out.wav') }))).code).toBe('output-exists');
      expect(await listAll(elsewhere)).toEqual([]);
    });
  });

  describe('dry run and the edit decision list', () => {
    it('plans exactly what a real run does, and writes no audio', async () => {
      const dir = await tmp.make();
      const path = await writeWav(join(dir, 'talk.wav'), twoPauses());
      const dry = await removeSilenceFile({ inputPath: path, dryRun: true });
      expect(await listAll(dir)).toEqual(['talk.wav']);
      expect(dry).toMatchObject({ dryRun: true, outputPath: null, outputBytes: null, wouldWritePath: join(dir, 'talk.trimmed.wav') });
      expect(dry.summary).toMatch(/^Dry run: /);
      expect(dry.timings.writeMs).toBeNull();

      const real = await removeSilenceFile({ inputPath: path });
      expect(real.result).toEqual(dry.result);
      expect(real.cuts).toEqual(dry.cuts);
    });

    it('writes the list as JSON or CSV, chosen by the file extension', async () => {
      const dir = await tmp.make();
      const path = await writeWav(join(dir, 'talk.wav'), twoPauses());
      const json = await removeSilenceFile({ inputPath: path, dryRun: true, edlPath: join(dir, 'cuts.json') });
      expect(json.edlPath).toBe(join(dir, 'cuts.json'));
      const parsed = JSON.parse(await readFile(join(dir, 'cuts.json'), 'utf8')) as { removeRanges: unknown[] };
      expect(parsed.removeRanges).toHaveLength(2);
      expect(await readFile(join(dir, 'cuts.json'), 'utf8')).not.toContain(dir);

      const csv = await removeSilenceFile({ inputPath: path, dryRun: true, edlPath: join(dir, 'cuts.csv') });
      expect(csv.edlPath).toBe(join(dir, 'cuts.csv'));
      expect((await readFile(join(dir, 'cuts.csv'), 'utf8')).trim().split('\n')).toHaveLength(1 + 2);
      expect(await listAll(dir)).toEqual(['cuts.csv', 'cuts.json', 'talk.wav']);
    });

    it('writes the list next to a real result, and refuses to replace an existing list before doing any work', async () => {
      const dir = await tmp.make();
      const path = await writeWav(join(dir, 'talk.wav'), talk());
      await writeFile(join(dir, 'cuts.json'), '{"mine":true}');
      const error = await failure(removeSilenceFile({ inputPath: path, edlPath: join(dir, 'cuts.json') }));
      expect(error.code).toBe('output-exists');
      expect(await readFile(join(dir, 'cuts.json'), 'utf8')).toBe('{"mine":true}');
      expect(await listAll(dir)).toEqual(['cuts.json', 'talk.wav']); // no audio was written either

      const ok = await removeSilenceFile({ inputPath: path, edlPath: join(dir, 'new.json') });
      expect(ok.outputPath).toBe(join(dir, 'talk.trimmed.wav'));
      expect(existsSync(join(dir, 'new.json'))).toBe(true);
    });

    it('refuses a list path that is the input or the audio output', async () => {
      const dir = await tmp.make();
      const path = await writeWav(join(dir, 'talk.wav'), talk());
      expect((await failure(removeSilenceFile({ inputPath: path, edlPath: path, edlFormat: 'json' }))).code).toBe('output-is-input');
      expect((await failure(removeSilenceFile({ inputPath: path, outputPath: join(dir, 'x.wav'), edlPath: join(dir, 'x.wav'), edlFormat: 'json' }))).code).toBe('invalid-argument');
      expect((await failure(removeSilenceFile({ inputPath: path, edlPath: join(dir, 'cuts.txt') }))).message).toMatch(/edlPath must end in \.json or \.csv/);
    });
  });

  describe('outputs', () => {
    it('creates missing output folders', async () => {
      const dir = await tmp.make();
      const path = await writeWav(join(dir, 'talk.wav'), talk());
      const result = await removeSilenceFile({ inputPath: path, outputPath: join(dir, 'a', 'b', 'out.wav') });
      expect(existsSync(result.outputPath!)).toBe(true);
      const viaDir = await removeSilenceFile({ inputPath: path, outputDir: join(dir, 'results') });
      expect(viaDir.outputPath).toBe(join(dir, 'results', 'talk.trimmed.wav'));
    });

    it('rejects formats it cannot write and options that make no sense', async () => {
      const dir = await tmp.make();
      const path = await writeWav(join(dir, 'talk.wav'), talk());
      expect((await failure(removeSilenceFile({ inputPath: path, outputPath: join(dir, 'x.ogg') }))).code).toBe('unsupported-format');
      expect((await failure(removeSilenceFile({ inputPath: path, bitrateKbps: 100 }))).message).toBe('bitrateKbps must be one of 128, 192, 256, 320 (got 100).');
      expect(await listAll(dir)).toEqual(['talk.wav']);
    });

    it('reports a folder that cannot be created as unwritable, not as a crash', async () => {
      const dir = await tmp.make();
      const path = await writeWav(join(dir, 'talk.wav'), talk());
      await writeFile(join(dir, 'a-file'), 'x');
      const error = await failure(removeSilenceFile({ inputPath: path, outputPath: join(dir, 'a-file', 'sub', 'out.wav') }));
      expect(error.code).toBe('output-unwritable');
    });
  });

  describe('review and warnings', () => {
    it('flags a result that lost most of the recording', async () => {
      const dir = await tmp.make();
      const result = await removeSilenceFile({ inputPath: await writeWav(join(dir, 'pauses.wav'), mostlyPause()) });
      expect(result).toMatchObject({ needsReview: true, reviewReason: 'high-removal' });
      expect(result.reviewAdvice).toContain('https://mediawisp.com/');
    });

    it('still writes the file when there is nothing to cut, and says so', async () => {
      const dir = await tmp.make();
      const source = buildMono(16000, [{ kind: 'tone', seconds: 2 }]);
      const result = await removeSilenceFile({ inputPath: await writeWav(join(dir, 'tone.wav'), source) });
      expect(result.result.cutCount).toBe(0);
      expect(result.warnings[0]).toMatch(/nothing would be removed/);
      expect((await readBack(result.outputPath!)).frames).toBe(source.frames);
    });
  });

  describe('progress, cancellation and cleanup', () => {
    it('reports reading, detecting and writing in that order', async () => {
      const dir = await tmp.make();
      const path = await writeWav(join(dir, 'talk.wav'), twoPauses());
      const events: ProgressEvent[] = [];
      await removeSilenceFile({ inputPath: path }, { onProgress: (event) => events.push(event) });
      expect([...new Set(events.map((event) => event.stage))]).toEqual(['reading', 'detecting', 'writing']);
      expect(events.at(-1)).toMatchObject({ stage: 'writing', fraction: 1 });
    });

    it.each(['reading', 'detecting', 'writing'] as const)('can be cancelled while %s, and leaves no file, part file or temporary folder behind', async (stage) => {
      const dir = await tmp.make();
      const path = await writeWav(
        join(dir, 'long.wav'),
        buildMono(44100, [
          { kind: 'tone', seconds: 40 },
          { kind: 'silence', seconds: 20 },
          { kind: 'tone', seconds: 40 },
        ]),
      );
      const scratch = await tmp.scratch();
      const controller = new AbortController();
      const error = await failure(
        removeSilenceFile(
          { inputPath: path },
          {
            signal: controller.signal,
            onProgress: (event) => {
              if (event.stage === stage) controller.abort();
            },
          },
        ),
      );
      expect(error.code).toBe('cancelled');
      expect(await listAll(dir)).toEqual(['long.wav']);
      expect(await listAll(scratch)).toEqual([]);
      expect(liveTempCount()).toBe(0);
    });

    it('does nothing at all when it is already cancelled', async () => {
      const dir = await tmp.make();
      const path = await writeWav(join(dir, 'talk.wav'), talk());
      const events: ProgressEvent[] = [];
      const error = await failure(removeSilenceFile({ inputPath: path }, { signal: AbortSignal.abort(), onProgress: (event) => events.push(event) }));
      expect(error.code).toBe('cancelled');
      expect(await listAll(dir)).toEqual(['talk.wav']);
    });

    it('cleans up after a failure in the middle of writing (the folder disappears under it)', async () => {
      const dir = await tmp.make();
      const path = await writeWav(
        join(dir, 'long.wav'),
        buildMono(44100, [
          { kind: 'tone', seconds: 30 },
          { kind: 'silence', seconds: 10 },
          { kind: 'tone', seconds: 30 },
        ]),
      );
      const out = join(dir, 'results', 'out.wav');
      let removed = false;
      const error = await failure(
        removeSilenceFile(
          { inputPath: path, outputPath: out },
          {
            // Synchronous on purpose: the engine does not wait for progress callbacks, and the race must not decide the test.
            onProgress: (event) => {
              if (event.stage === 'writing' && !removed) {
                removed = true;
                rmSync(join(dir, 'results'), { recursive: true, force: true });
              }
            },
          },
        ),
      );
      expect(error.code).toBe('output-unwritable');
      expect(error.message).toMatch(/Cannot write .*: the folder does not exist/);
      expect(existsSync(out)).toBe(false);
      expect(liveTempCount()).toBe(0);
    });
  });
});

describe('batch', () => {
  async function folderOf(files: Record<string, PcmSource | string>): Promise<string> {
    const dir = await tmp.make();
    for (const [name, content] of Object.entries(files)) {
      if (typeof content === 'string') await writeFile(join(dir, name), content);
      else await writeWav(join(dir, name), content);
    }
    return dir;
  }

  describe('listBatchInputs', () => {
    it('lists audio files in natural order, skipping hidden files, earlier results and other types', async () => {
      const dir = await folderOf({ 'ep10.wav': talk(), 'ep2.wav': talk(), 'ep1.WAV': talk(), '.hidden.wav': talk(), 'ep1.trimmed.wav': talk(), 'notes.txt': 'x', 'song.mp3': 'x' });
      await mkdir(join(dir, 'nested.wav'));
      expect((await listBatchInputs({ inputDir: dir })).map((path) => path.slice(dir.length + 1))).toEqual(['ep1.WAV', 'ep2.wav', 'ep10.wav', 'song.mp3']);
      expect((await listBatchInputs({ inputDir: dir, extensions: ['wav'] })).map((path) => path.slice(dir.length + 1))).toEqual(['ep1.WAV', 'ep2.wav', 'ep10.wav']);
      expect((await listBatchInputs({ inputDir: dir, extensions: ['.mp3'] })).map((path) => path.slice(dir.length + 1))).toEqual(['song.mp3']);
    });

    it('needs exactly one of inputPaths and inputDir, and at least one file', async () => {
      const dir = await folderOf({ 'a.wav': talk() });
      expect((await failure(listBatchInputs({}))).code).toBe('invalid-argument');
      expect((await failure(listBatchInputs({ inputPaths: [join(dir, 'a.wav')], inputDir: dir }))).code).toBe('invalid-argument');
      expect((await failure(listBatchInputs({ inputPaths: [] }))).code).toBe('invalid-argument');
      const empty = await tmp.make();
      const error = await failure(listBatchInputs({ inputDir: empty }));
      expect(error.code).toBe('input-not-found');
      expect(error.hint).toMatch(/extensions/);
      expect((await failure(listBatchInputs({ inputDir: join(dir, 'nope') }))).code).toBe('input-not-found');
      expect((await failure(listBatchInputs({ inputPaths: Array.from({ length: 1001 }, (_, i) => `/x/${i}.wav`) }))).message).toMatch(/At most 1000 files/);
    });
  });

  it('processes every file, one result next to each input, and totals them up', async () => {
    const dir = await folderOf({ 'a.wav': talk(), 'b.wav': longTalk() });
    const result = await batchRemoveSilence({ inputDir: dir });
    expect(result).toMatchObject({ total: 2, done: 2, failed: 0, skipped: 0, stoppedBecause: null, needsReview: [], reviewAdvice: null });
    expect(result.files.map((file) => file.status)).toEqual(['done', 'done']);
    expect(result.files.map((file) => file.outputPath)).toEqual([join(dir, 'a.trimmed.wav'), join(dir, 'b.trimmed.wav')]);
    expect(await listAll(dir)).toEqual(['a.trimmed.wav', 'a.wav', 'b.trimmed.wav', 'b.wav']);
    expect(result.totalOriginalSeconds).toBe(11);
    const saved = result.files.reduce((sum, file) => sum + file.removedSeconds!, 0);
    expect(result.totalSavedSeconds).toBeCloseTo(saved, 2);
    expect(result.summary).toMatch(/^2 of 2 files done, \d+(\.\d)? s removed\.$/);
  });

  it('puts results in outputDir, created on demand, and takes an explicit list of files', async () => {
    const dir = await folderOf({ 'a.wav': talk(), 'b.wav': talk() });
    const out = join(dir, 'cleaned');
    const result = await batchRemoveSilence({ inputPaths: [join(dir, 'b.wav'), join(dir, 'a.wav')], outputDir: out });
    expect(result.files.map((file) => file.inputPath)).toEqual([join(dir, 'b.wav'), join(dir, 'a.wav')]); // the order given
    expect(await listAll(out)).toEqual(['a.trimmed.wav', 'b.trimmed.wav']);
  });

  it('skips a file whose result already exists, never replacing it, and says so', async () => {
    const dir = await folderOf({ 'a.wav': talk(), 'b.wav': talk() });
    await writeFile(join(dir, 'a.trimmed.wav'), 'MINE');
    const result = await batchRemoveSilence({ inputPaths: [join(dir, 'a.wav'), join(dir, 'b.wav')] });
    expect(result).toMatchObject({ done: 1, skipped: 1, failed: 0 });
    expect(result.files[0]).toMatchObject({ status: 'skipped', reason: 'output-exists' });
    expect(await readFile(join(dir, 'a.trimmed.wav'), 'utf8')).toBe('MINE');
    expect(result.summary).toContain('1 skipped (output exists)');
  });

  it('carries on after a file that cannot be read, and reports it with a hint', async () => {
    const dir = await folderOf({ 'a.wav': talk(), 'b.wav': talk() });
    const result = await batchRemoveSilence({ inputPaths: [join(dir, 'a.wav'), join(dir, 'missing.wav'), join(dir, 'b.wav')] });
    expect(result).toMatchObject({ total: 3, done: 2, failed: 1, stoppedBecause: null });
    expect(result.files[1]).toMatchObject({ status: 'failed', error: { code: 'input-not-found' } });
    expect(result.files[1]!.error!.hint).toMatch(/absolute path/);
    expect(result.summary).toContain('1 failed');
  });

  it('stops at the first failure when continueOnError is off, and says what was not processed', async () => {
    const dir = await folderOf({ 'a.wav': talk(), 'b.wav': talk() });
    const result = await batchRemoveSilence({ inputPaths: [join(dir, 'missing.wav'), join(dir, 'a.wav'), join(dir, 'b.wav')], continueOnError: false });
    expect(result).toMatchObject({ done: 0, failed: 1, stoppedBecause: 'error' });
    expect(result.files).toHaveLength(1);
    expect(result.summary).toContain('2 not processed');
    expect(await listAll(dir)).toEqual(['a.wav', 'b.wav']);
  });

  it('collects the files worth a second look', async () => {
    const dir = await folderOf({ 'fine.wav': talk(), 'pauses.wav': mostlyPause() });
    const result = await batchRemoveSilence({ inputDir: dir });
    expect(result.needsReview).toHaveLength(1);
    expect(result.needsReview[0]).toMatchObject({ inputPath: join(dir, 'pauses.wav'), reason: 'high-removal' });
    expect(result.reviewAdvice).toContain('https://mediawisp.com/');
    expect(result.summary).toContain('1 worth a review');
  });

  it('can be cancelled between files: finished files stay, nothing is half-written', async () => {
    const dir = await folderOf({ 'a.wav': talk(), 'b.wav': talk(), 'c.wav': talk() });
    const scratch = await tmp.scratch();
    const controller = new AbortController();
    const result = await batchRemoveSilence(
      { inputDir: dir },
      {
        signal: controller.signal,
        onProgress: (event) => {
          if (event.file?.index === 1 && event.stage === 'reading') controller.abort();
        },
      },
    );
    expect(result.stoppedBecause).toBe('cancelled');
    expect(result.done).toBe(1);
    expect(result.summary).toContain('2 not processed');
    expect(await listAll(dir)).toEqual(['a.trimmed.wav', 'a.wav', 'b.wav', 'c.wav']);
    expect(await listAll(scratch)).toEqual([]);
  });

  it('labels progress with the file it belongs to', async () => {
    const dir = await folderOf({ 'a.wav': talk(), 'b.wav': talk() });
    const events: ProgressEvent[] = [];
    await batchRemoveSilence({ inputDir: dir }, { onProgress: (event) => events.push(event) });
    expect(events.every((event) => event.file !== undefined)).toBe(true);
    expect([...new Set(events.map((event) => event.file!.index))]).toEqual([0, 1]);
    expect(events[0]!.file).toEqual({ index: 0, count: 2, name: 'a.wav' });
    expect(events[0]!.message).toContain('file 1/2: a.wav');
  });

  it('checks the shared settings before starting', async () => {
    const dir = await folderOf({ 'a.wav': talk() });
    expect((await failure(batchRemoveSilence({ inputDir: dir, thresholdDbfs: 0 }))).code).toBe('invalid-argument');
    expect((await failure(batchRemoveSilence({ inputDir: dir, bitrateKbps: 64 }))).code).toBe('invalid-argument');
    expect(await listAll(dir)).toEqual(['a.wav']);
  });
});

describe('results are plain data', () => {
  it('survive JSON unchanged, so they can be returned over MCP as they are', async () => {
    const dir = await tmp.make();
    const path = await writeWav(join(dir, 'talk.wav'), twoPauses());
    const analysis = await analyzeFile({ inputPath: path, edlFormat: 'json' });
    expect(JSON.parse(JSON.stringify(analysis))).toEqual(analysis);
    const removal: RemoveResult = await removeSilenceFile({ inputPath: path, dryRun: true });
    expect(JSON.parse(JSON.stringify(removal))).toEqual(removal);
  });
});
