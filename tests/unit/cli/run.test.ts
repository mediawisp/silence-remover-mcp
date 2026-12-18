import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { runCli } from '@/cli/run';
import { helpFor } from '@/cli/help';
import type { PcmSource } from '@/core/audio';
import { describePresets } from '@/engine';
import { createMcpApp, SERVER_NAME } from '@/mcp/server';
import { VERSION } from '@/version';
import { cli, cliJson, makeRig } from '../../helpers/cli';
import { hasFfmpeg, listAll, sha256, transcode, useTempDirs } from '../../helpers/env';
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

/** Two pauses, so a plan has two cuts. */
const twoPauses = (): PcmSource =>
  buildMono(16000, [
    { kind: 'tone', seconds: 1 },
    { kind: 'silence', seconds: 1.5 },
    { kind: 'tone', seconds: 1 },
    { kind: 'silence', seconds: 1.5 },
    { kind: 'tone', seconds: 1 },
  ]);

/** Long enough that voice detection is still busy after the first progress line. */
const longRecording = (seconds: number): PcmSource =>
  buildMono(16000, [
    { kind: 'noise', seconds: seconds / 2, amp: 0.05 },
    { kind: 'silence', seconds: 2 },
    { kind: 'noise', seconds: seconds / 2, amp: 0.05, seed: 11 },
  ]);

/** Names that only make sense to an MCP client; none may appear in what the command line prints. */
const MCP_ONLY_WORDS =
  /\b(thresholdDbfs|minSilenceMs|retainedPauseMs|paddingMs|fadeMs|vadSensitivity|outputPath|outputDir|outputFormat|edlPath|edlFormat|bitrateKbps|maxCuts|dryRun|includeFileName|trimHead|trimTail|inputPath|inputDir|MEDIAWISP_MAX_MEMORY_MB)\b/;

const GARBAGE = Buffer.from('this is not audio '.repeat(200));

const COMMANDS = ['analyze', 'remove', 'batch', 'presets', 'doctor', 'mcp'] as const;

describe('silence-remover-mcp: the program', () => {
  describe('overview, help and version', () => {
    it.each(['--version', '-v', 'version'])('prints the version for %s', async (flag) => {
      const run = await cli([flag]);
      expect(run).toEqual({ code: 0, stdout: `silence-remover-mcp ${VERSION}\n`, stderr: '' });
    });

    it.each([['--help'], ['-h'], ['help']])('shows the overview for %s', async (flag) => {
      const run = await cli([flag]);
      expect(run.code).toBe(0);
      expect(run.stderr).toBe('');
      for (const command of COMMANDS) expect(run.stdout).toContain(command);
      expect(run.stdout).toContain(`silence-remover-mcp ${VERSION}`);
    });

    it('shows the overview, and does not start a server, when a person types the bare command in a terminal', async () => {
      const run = await cli([], { stdinTty: true });
      expect(run.code).toBe(0);
      expect(run.stdout).toContain('Usage:');
      expect(run.stdout).toContain('Commands:');
    });

    it.each(COMMANDS)('shows the help of %s, with --help and with "help %s"', async (command) => {
      const viaFlag = await cli([command, '--help']);
      const viaHelp = await cli(['help', command]);
      expect(viaFlag.code).toBe(0);
      expect(viaFlag.stdout).toBe(helpFor(command));
      expect(viaHelp.stdout).toBe(viaFlag.stdout);
      expect(viaFlag.stdout).toContain(`Usage: silence-remover-mcp ${command}`);
    });

    it('does not make up help for a topic that does not exist', async () => {
      const run = await cli(['help', 'frobnicate']);
      expect(run.code).toBe(2);
      expect(run.stdout).toBe('');
      expect(run.stderr).toContain('No help for "frobnicate"');
    });
  });

  describe('mistakes in how the program is called', () => {
    it('reports an unknown command and lists the real ones, exit code 2', async () => {
      const run = await cli(['frobnicate']);
      expect(run.code).toBe(2);
      expect(run.stdout).toBe('');
      expect(run.stderr).toContain('Unknown command "frobnicate". Commands: analyze, remove, batch, presets, doctor, mcp.');
      expect(run.stderr).toContain('Run "silence-remover-mcp --help" for usage.');
    });

    it('reports an unknown first option as an option', async () => {
      const run = await cli(['--frobnicate']);
      expect(run.code).toBe(2);
      expect(run.stderr).toContain('Unknown option "--frobnicate"');
    });

    it('guesses what a person meant who passed a file name straight away', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), talk());
      const run = await cli([file]);
      expect(run.code).toBe(2);
      expect(run.stderr).toContain(`Did you mean: silence-remover-mcp remove ${file}`);
      expect(run.stderr).toContain(`silence-remover-mcp analyze ${file}`);
    });

    it.each<[string[], RegExp]>([
      [['analyze'], /analyze needs a file\./],
      [['remove'], /remove needs a file\./],
      [['analyze', 'a.wav', 'b.wav'], /analyze takes one file \(got 2\)\. Use "silence-remover-mcp batch" for many files\./],
      [['analyze', 'a.wav', '--bogus'], /Unknown option '--bogus'\./],
      [['analyze', 'a.wav', '--threshold'], /--threshold/],
      [['analyze', 'a.wav', '--threshold', 'abc'], /--threshold must be a number \(got "abc"\)\./],
      [['analyze', 'a.wav', '--max-cuts', '1.5'], /--max-cuts must be a whole number/],
      [['analyze', 'a.wav', '--max-memory-mb', '10'], /--max-memory-mb must be at least 64/],
      [['analyze', 'a.wav', '--edl-format', 'xml'], /--edl-format must be json or csv/],
      [['remove', 'a.wav', '--format', 'ogg'], /--format must be wav, mp3, m4a or flac/],
      [['remove', 'a.wav', '--bitrate', '100'], /--bitrate must be one of/],
      [['remove', 'a.wav', '-o', 'b.wav', '--format', 'mp3'], /--format only names the default output file/],
      [['batch'], /batch needs a folder or a list of files\./],
      [['presets', 'extra'], /presets takes no arguments\./],
      [['doctor', 'extra'], /doctor takes no arguments\./],
      [['mcp', 'extra'], /mcp takes no arguments\./],
    ])('exit 2 and a one-line reason for: %j', async (args, reason) => {
      const run = await cli(args);
      expect(run.code).toBe(2);
      expect(run.stdout).toBe('');
      expect(run.stderr).toMatch(/^Error: /);
      expect(run.stderr).toMatch(reason);
      expect(run.stderr).toContain(`Run "silence-remover-mcp ${args[0]} --help" for the options.`);
    });

    it('wants a folder, or files, for batch, not both, and --ext only with a folder', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'a.wav'), talk());
      const both = await cli(['batch', dir, file]);
      expect(both.code).toBe(2);
      expect(both.stderr).toContain('Give one folder, or a list of files, but not both.');
      const ext = await cli(['batch', file, '--ext', 'wav']);
      expect(ext.code).toBe(2);
      expect(ext.stderr).toContain('--ext only applies when you give a folder.');
    });
  });

  describe('analyze', () => {
    it('reports the plan and changes nothing', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), talk());
      const before = await sha256(file);
      const run = await cli(['analyze', file]);
      expect(run.code).toBe(0);
      expect(run.stderr).toBe('');
      expect(run.stdout).toContain(file);
      expect(run.stdout).toMatch(/Input\s+3\.5 s, wav, 16000 Hz, mono/);
      expect(run.stdout).toMatch(/Settings\s+preset natural-podcast; volume threshold -40 dBFS; pauses of 700 ms or more are shortened to 300 ms/);
      expect(run.stdout).toMatch(/Result\s+2\.\d s instead of 3\.5 s: 1\.\d s removed \(3\d\.\d%\) in 1 cut, the longest 1\.\d s/);
      expect(run.stdout).toMatch(/Cuts:\n {2}1 {2}0:01\.\d{3} - 0:02\.\d{3} {2}1\.\d s/);
      expect(run.stdout).toMatch(/Took \d+ (ms|s) \(/);
      expect(await listAll(dir)).toEqual(['talk.wav']);
      expect(await sha256(file)).toBe(before);
    });

    it('takes a negative threshold written the natural way', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), talk());
      const run = await cliJson<{ settings: { thresholdDbfs: number; preset: string; basePreset: string } }>(['analyze', file, '--threshold', '-45']);
      expect(run.code).toBe(0);
      expect(run.json.settings).toMatchObject({ thresholdDbfs: -45, preset: 'custom', basePreset: 'natural-podcast' });
      const joined = await cliJson<{ settings: { thresholdDbfs: number } }>(['analyze', file, '--threshold=-45']);
      expect(joined.json.settings.thresholdDbfs).toBe(-45);
    });

    it('--json prints one JSON document, and only that, on stdout', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), talk());
      const run = await cliJson<{ summary: string; cuts: { total: number; items: unknown[] }; edlPath: string | null; needsReview: boolean }>(['analyze', file], { tty: true });
      expect(run.code).toBe(0);
      expect(run.stdout.trimEnd()).toBe(JSON.stringify(run.json, null, 2));
      expect(run.json.cuts.total).toBe(1);
      expect(run.json.cuts.items).toHaveLength(1);
      expect(run.json.edlPath).toBeNull();
      expect(run.json.summary).toMatch(/would be removed in 1 cut \(volume threshold -40 dBFS\)\.$/);
    });

    it('gives the same result as the MCP tool (apart from timings and the cut list file)', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), twoPauses());
      const run = await cliJson<Record<string, unknown>>(['analyze', file, '--preset', 'tight-narration', '--edl-format', 'csv']);
      const viaMcp = await callMcpTool('analyze_silence', { inputPath: file, preset: 'tight-narration', edlFormat: 'csv' });
      const { timings: _cliTimings, edlPath, ...fromCli } = run.json;
      const { timings: _mcpTimings, ...fromMcp } = viaMcp;
      expect(edlPath).toBeNull();
      expect(fromCli).toEqual(fromMcp);
      expect((fromCli.edl as { format: string }).format).toBe('csv');
    });

    it('writes the cut list to a file, and never replaces an earlier one without --force', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), talk());
      const edl = join(dir, 'cuts.json');
      const first = await cli(['analyze', file, '--edl', edl]);
      expect(first.code).toBe(0);
      expect(first.stdout).toContain(`Cut list written to ${edl}`);
      const parsed = JSON.parse(await readFile(edl, 'utf8')) as { removeRanges: unknown[] };
      expect(parsed.removeRanges).toHaveLength(1);
      const content = await readFile(edl, 'utf8');
      expect(content).not.toContain('talk.wav');

      await writeFile(edl, 'keep me');
      const second = await cli(['analyze', file, '--edl', edl]);
      expect(second.code).toBe(1);
      expect(second.stderr).toMatch(/^Error \(output-exists\): /);
      expect(second.stderr).toContain('Or pass --force to replace it');
      expect(await readFile(edl, 'utf8')).toBe('keep me');

      const forced = await cli(['analyze', file, '--edl', edl, '--force']);
      expect(forced.code).toBe(0);
      expect(await readFile(edl, 'utf8')).toBe(content);
    });

    it('picks the cut list format from the extension, or from --edl-format, and can print it inline', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), talk());
      const csvFile = join(dir, 'cuts.csv');
      expect((await cli(['analyze', file, '--edl', csvFile])).code).toBe(0);
      expect((await readFile(csvFile, 'utf8')).split('\n')[0]).toBe('index,start_frame,end_frame,start_seconds,end_seconds,duration_seconds,sample_rate');

      const inline = await cli(['analyze', file, '--edl-format', 'csv']);
      expect(inline.code).toBe(0);
      expect(inline.stdout).toContain('Cut list (csv):');
      expect(inline.stdout).toContain('index,start_frame,end_frame');
      expect(await listAll(dir)).toEqual(['cuts.csv', 'talk.wav']);

      const named = await cli(['analyze', file, '--edl', join(dir, 'cuts.json'), '--include-file-name']);
      expect(named.code).toBe(0);
      expect(await readFile(join(dir, 'cuts.json'), 'utf8')).toContain('talk.wav');
    });

    it('limits how many cuts are listed on the screen, and says how many more there are', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), twoPauses());
      const run = await cli(['analyze', file, '--max-cuts', '1']);
      expect(run.code).toBe(0);
      expect(run.stdout).toContain('Cuts (first 1 of 2):');
      expect(run.stdout).toContain('... and 1 more (see --max-cuts, or --edl to write them all to a file)');
      const none = await cli(['analyze', file, '--max-cuts', '0']);
      expect(none.stdout).not.toContain('Cuts');
      expect(none.stdout).toMatch(/in 2 cuts/);
    });

    it('flags a result that is worth a look and points to the browser version', async () => {
      const dir = await tmp.make();
      const file = await writeWav(
        join(dir, 'mostly-pause.wav'),
        buildMono(16000, [
          { kind: 'tone', seconds: 1 },
          { kind: 'silence', seconds: 10 },
          { kind: 'tone', seconds: 1 },
        ]),
      );
      const run = await cli(['analyze', file]);
      expect(run.code).toBe(0);
      expect(run.stdout).toMatch(/Worth a look: \d+(\.\d)?% of the recording is removed/);
      expect(run.stdout).toContain('https://mediawisp.com/');
      expect(run.stdout).not.toMatch(MCP_ONLY_WORDS);
    });

    it('does not cut a recording that is silent from start to end, and says why', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'quiet.wav'), buildMono(16000, [{ kind: 'silence', seconds: 3 }]));
      const run = await cli(['remove', file, '--operation', 'remove', '--padding', '0']);
      expect(run.code).toBe(0);
      expect(run.stdout).toMatch(/Result\s+3 s instead of 3 s: 0 ms removed \(0%\) in 0 cuts/);
      expect(run.stdout).toMatch(/Note: The whole recording is below the threshold \(or contains no speech\), so no cuts were proposed\. Check the file, or lower --threshold\./);
      expect(run.stdout).not.toMatch(MCP_ONLY_WORDS);
    });

    it('explains settings that have no effect, in terms of flags', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), talk());
      const run = await cli(['analyze', file, '--operation', 'trim-ends', '--keep-pause', '100']);
      expect(run.code).toBe(0);
      expect(run.stdout).toMatch(/Note: --keep-pause has no effect with the operation "trim-ends"/);
      expect(run.stdout).not.toMatch(MCP_ONLY_WORDS);
    });
  });

  describe('failures that are about a file or a setting, not about how the program was called (exit 1)', () => {
    it.each<[string, (dir: string) => Promise<string[]>, RegExp, RegExp?]>([
      [
        'a missing file',
        async (dir) => ['analyze', join(dir, 'nothere.wav')],
        /^Error \(input-not-found\): File not found: /,
        /Check the spelling\. A relative path starts from the folder you are in\./,
      ],
      ['a folder instead of a file', async (dir) => ['analyze', dir], /^Error \(input-not-a-file\): .* is a folder\./, /use the "batch" command for a whole folder/],
      [
        'a file that is not audio',
        async (dir) => {
          await writeFile(join(dir, 'noise.wav'), GARBAGE);
          return ['analyze', join(dir, 'noise.wav')];
        },
        /^Error \(invalid-audio\): /,
      ],
      [
        'an empty file',
        async (dir) => {
          await writeFile(join(dir, 'empty.wav'), '');
          return ['analyze', join(dir, 'empty.wav')];
        },
        /^Error \(input-empty\): /,
      ],
      [
        'a threshold out of range',
        async (dir) => ['analyze', await writeWav(join(dir, 'talk.wav'), talk()), '--threshold', '-90'],
        /^Error \(invalid-argument\): --threshold must be between -70 and -15 dBFS \(got -90\)\./,
      ],
      [
        'a misspelled mode',
        async (dir) => ['analyze', await writeWav(join(dir, 'talk.wav'), talk()), '--mode', 'magic'],
        /^Error \(invalid-argument\): --mode must be one of threshold, auto-noise-floor, vad \(got "magic"\)\./,
      ],
      [
        'a misspelled preset',
        async (dir) => ['remove', await writeWav(join(dir, 'talk.wav'), talk()), '--preset', 'loud'],
        /^Error \(invalid-argument\): --preset must be one of /,
      ],
      [
        'a recording that does not fit the memory limit',
        async (dir) => ['remove', await writeWav(join(dir, 'talk.wav'), talk()), '--max-memory-mb', '64'],
        /^Error \(too-large\): This recording needs about /,
        /Or raise the limit with --max-memory-mb \(megabytes\)/,
      ],
    ])('%s', async (_name, prepare, message, hint) => {
      const dir = await tmp.make();
      const args = await prepare(dir);
      const before = await listAll(dir);
      const run = await cli(args);
      expect(run.code).toBe(1);
      expect(run.stdout).toBe('');
      expect(run.stderr).toMatch(message);
      if (hint) expect(run.stderr).toMatch(hint);
      expect(run.stderr).not.toMatch(MCP_ONLY_WORDS);
      expect(run.stderr).not.toContain('Unexpected error');
      expect(await listAll(dir)).toEqual(before);
    });

    it('with --json, the error is a JSON object on stdout, in the same words as on stderr', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), talk());
      const run = await cli(['analyze', file, '--threshold', '-90', '--json']);
      expect(run.code).toBe(1);
      const parsed = JSON.parse(run.stdout) as { error: { code: string; message: string; hint?: string } };
      expect(parsed.error.code).toBe('invalid-argument');
      expect(parsed.error.message).toBe('--threshold must be between -70 and -15 dBFS (got -90).');
      expect(run.stderr).toContain(parsed.error.message);

      const existing = join(dir, 'talk.trimmed.wav');
      await writeFile(existing, 'precious');
      const clash = await cli(['remove', file, '--json']);
      expect(clash.code).toBe(1);
      const clashJson = JSON.parse(clash.stdout) as { error: { code: string; hint: string } };
      expect(clashJson.error.code).toBe('output-exists');
      expect(clashJson.error.hint).toContain('--force');
      expect(await readFile(existing, 'utf8')).toBe('precious');
    });
  });

  describe('remove', () => {
    it('writes "<name>.trimmed.wav" next to the input and leaves the input as it was', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), talk());
      const before = await sha256(file);
      const run = await cli(['remove', file]);
      expect(run.code).toBe(0);
      expect(run.stderr).toBe('');
      const output = join(dir, 'talk.trimmed.wav');
      expect(run.stdout).toMatch(new RegExp(`Wrote ${escape(output)} \\(\\d+ KB, wav\\)`));
      expect(await listAll(dir)).toEqual(['talk.trimmed.wav', 'talk.wav']);
      expect(await sha256(file)).toBe(before);
      const result = await cliJson<{ input: { durationSeconds: number } }>(['analyze', output]);
      expect(result.json.input.durationSeconds).toBeGreaterThan(2);
      expect(result.json.input.durationSeconds).toBeLessThan(2.6);
    });

    it('never replaces an existing result, and --force replaces it and nothing else', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), talk());
      const output = join(dir, 'talk.trimmed.wav');
      await writeFile(output, 'precious');
      const refused = await cli(['remove', file]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toMatch(/^Error \(output-exists\): .*already exists, and existing files are never overwritten\./);
      expect(refused.stderr).toContain('Or pass --force to replace it (the input file is never replaced).');
      expect(await readFile(output, 'utf8')).toBe('precious');

      const before = await sha256(file);
      const forced = await cli(['remove', file, '--force', '-q']);
      expect(forced.code).toBe(0);
      expect((await readFile(output)).subarray(0, 4).toString()).toBe('RIFF');
      expect(await sha256(file)).toBe(before);
      expect(await listAll(dir)).toEqual(['talk.trimmed.wav', 'talk.wav']);
    });

    it('does not replace the input itself even with --force', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), talk());
      const before = await sha256(file);
      for (const target of [file, join(dir, '.', 'talk.wav')]) {
        const run = await cli(['remove', file, '-o', target, '--force']);
        expect(run.code).toBe(1);
        expect(run.stderr).toMatch(/^Error \(output-is-input\): /);
      }
      expect(await sha256(file)).toBe(before);
      expect(await listAll(dir)).toEqual(['talk.wav']);
    });

    it('creates the folder of an output path that does not exist yet', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), talk());
      const output = join(dir, 'clean', 'deeper', 'out.wav');
      const run = await cli(['remove', file, '-o', output]);
      expect(run.code).toBe(0);
      expect(await listAll(join(dir, 'clean', 'deeper'))).toEqual(['out.wav']);
    });

    it('--dry-run writes no audio', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), talk());
      const run = await cli(['remove', file, '--dry-run']);
      expect(run.code).toBe(0);
      expect(run.stdout).toContain(`Dry run: no audio was written. It would go to ${join(dir, 'talk.trimmed.wav')}`);
      expect(run.stdout).not.toContain('Wrote ');
      expect(await listAll(dir)).toEqual(['talk.wav']);

      const edl = join(dir, 'plan.csv');
      const withEdl = await cli(['remove', file, '--dry-run', '--edl', edl]);
      expect(withEdl.code).toBe(0);
      expect(await listAll(dir)).toEqual(['plan.csv', 'talk.wav']);
    });

    it('--json gives the same fields as the MCP tool', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), twoPauses());
      const run = await cliJson<Record<string, unknown>>(['remove', file, '--dry-run', '--mode', 'auto-noise-floor']);
      expect(run.code).toBe(0);
      const viaMcp = await callMcpTool('remove_silence', { inputPath: file, dryRun: true, mode: 'auto-noise-floor' });
      const { timings: _a, ...fromCli } = run.json;
      const { timings: _b, ...fromMcp } = viaMcp;
      expect(fromCli).toEqual(fromMcp);
      expect(fromCli.dryRun).toBe(true);
    });

    it('--json after a real run names the file that was written', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), talk());
      const run = await cliJson<{ outputPath: string; outputBytes: number; outputFormat: string; dryRun: boolean }>(['remove', file, '-o', join(dir, 'a.wav')]);
      expect(run.code).toBe(0);
      expect(run.json).toMatchObject({ outputPath: join(dir, 'a.wav'), outputFormat: 'wav', dryRun: false });
      expect(run.json.outputBytes).toBe((await readFile(join(dir, 'a.wav'))).length);
    });

    it('shows a progress line only when stderr is a terminal and --quiet is not given, and clears it afterwards', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), talk());
      const piped = await cli(['remove', file, '-o', join(dir, 'a.wav')]);
      expect(piped.stderr).toBe('');
      const terminal = await cli(['remove', file, '-o', join(dir, 'b.wav')], { tty: true });
      expect(terminal.code).toBe(0);
      expect(terminal.stderr).toContain('\r\x1b[K');
      expect(terminal.stderr).toMatch(/(Reading the audio|Looking for silence|Writing the result)/);
      expect(terminal.stderr.endsWith('\r\x1b[K')).toBe(true);
      expect(terminal.stdout).not.toContain('\r');
      const quiet = await cli(['remove', file, '-o', join(dir, 'c.wav'), '-q'], { tty: true });
      expect(quiet.stderr).toBe('');
    });

    it('with a pause in the middle and --operation remove, cuts it out completely', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), talk());
      const kept = await cliJson<{ result: { resultSeconds: number } }>(['analyze', file]);
      const removed = await cliJson<{ result: { resultSeconds: number } }>(['analyze', file, '--operation', 'remove', '--padding', '50']);
      expect(removed.json.result.resultSeconds).toBeLessThan(kept.json.result.resultSeconds);
    });

    it('voice detection mode works through the command line and reports the share of speech', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), talk());
      const run = await cli(['analyze', file, '--mode', 'vad', '--vad-sensitivity', '0.8']);
      expect(run.code).toBe(0);
      expect(run.stdout).toMatch(/Settings\s+preset natural-podcast; voice detection \(sensitivity 0.8\)/);
      expect(run.stdout).toMatch(/Speech\s+\d+(\.\d)?% of the recording/);
    });
  });

  describe('other formats and ffmpeg', () => {
    it('says what to install when ffmpeg is needed and not there, and writes nothing', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), talk());
      const env = { MEDIAWISP_FFMPEG: join(dir, 'no-such-ffmpeg') };
      const toMp3 = await cli(['remove', file, '-o', join(dir, 'out.mp3')], { env });
      expect(toMp3.code).toBe(1);
      expect(toMp3.stderr).toMatch(/^Error \(ffmpeg-missing\): /);
      expect(toMp3.stderr).toMatch(/install|Install/);
      expect(await listAll(dir)).toEqual(['talk.wav']);

      await writeFile(join(dir, 'song.mp3'), GARBAGE);
      const fromMp3 = await cli(['analyze', join(dir, 'song.mp3')], { env });
      expect(fromMp3.code).toBe(1);
      expect(fromMp3.stderr).toMatch(/^Error \(ffmpeg-missing\): /);
    });

    it.skipIf(!hasFfmpeg)('reads and writes MP3 through ffmpeg', async () => {
      const dir = await tmp.make();
      const wav = await writeWav(join(dir, 'talk.wav'), twoPauses());
      const mp3 = join(dir, 'talk.mp3');
      await transcode(wav, mp3);
      const out = join(dir, 'clean.mp3');
      const run = await cli(['remove', mp3, '-o', out, '--bitrate', '128']);
      expect(run.code).toBe(0);
      expect(run.stdout).toContain('(decoded with ffmpeg)');
      expect(run.stdout).toMatch(/Wrote .*clean\.mp3 \(\d+ KB, mp3\)/);
      expect((await readFile(out)).length).toBeGreaterThan(1000);
      const again = await cliJson<{ input: { container: string; decoder: string } }>(['analyze', out]);
      expect(again.json.input).toMatchObject({ container: 'mp3', decoder: 'ffmpeg' });
    });

    it.skipIf(!hasFfmpeg)('names the output after the format asked for with --format', async () => {
      const dir = await tmp.make();
      const wav = await writeWav(join(dir, 'talk.wav'), talk());
      const run = await cli(['remove', wav, '--format', 'flac']);
      expect(run.code).toBe(0);
      expect(await listAll(dir)).toEqual(['talk.trimmed.flac', 'talk.wav']);
    });
  });

  describe('cancelling', () => {
    it('a run that is cancelled before it starts exits with 130 and does nothing', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'talk.wav'), talk());
      const controller = new AbortController();
      controller.abort();
      const run = await cli(['remove', file], { signal: controller.signal });
      expect(run.code).toBe(130);
      expect(run.stderr).toContain('Cancelled. Nothing was left behind.');
      expect(await listAll(dir)).toEqual(['talk.wav']);
    });

    it('Ctrl+C in the middle of voice detection stops it and leaves no partial output or temporary file', async () => {
      const dir = await tmp.make();
      const file = await writeWav(join(dir, 'long.wav'), longRecording(240));
      const scratch = await tmp.scratch();
      const controller = new AbortController();
      const run = await cli(['remove', file, '--mode', 'vad'], { tty: true, signal: controller.signal, onStderr: () => controller.abort() });
      expect(run.code).toBe(130);
      expect(run.stderr).toContain('Cancelled. Nothing was left behind.');
      expect(run.stdout).toBe('');
      expect(await listAll(dir)).toEqual(['long.wav']);
      expect(await listAll(scratch)).toEqual([]);
    });

    it('cancelling a batch stops it, exits with 130 and leaves nothing half written', async () => {
      const dir = await tmp.make();
      await writeWav(join(dir, 'a.wav'), longRecording(240));
      await writeWav(join(dir, 'b.wav'), longRecording(240));
      const out = join(dir, 'out');
      const scratch = await tmp.scratch();
      const controller = new AbortController();
      const run = await cli(['batch', dir, '--out-dir', out, '--mode', 'vad'], { tty: true, signal: controller.signal, onStderr: () => controller.abort() });
      expect(run.code).toBe(130);
      expect(run.stdout).toMatch(/not processed \(cancelled\)|cancelled/);
      expect(await readdir(out).catch(() => [])).toEqual([]);
      expect(await listAll(scratch)).toEqual([]);
    });
  });

  describe('batch', () => {
    it('processes a folder, leaves other files alone, and writes into --out-dir', async () => {
      const dir = await tmp.make();
      await writeWav(join(dir, 'a.wav'), talk());
      await writeWav(join(dir, 'b.wav'), twoPauses());
      await writeWav(join(dir, '.hidden.wav'), talk());
      await writeFile(join(dir, 'notes.txt'), 'not audio');
      const out = join(dir, 'clean');
      const run = await cli(['batch', dir, '--out-dir', out]);
      expect(run.code).toBe(0);
      expect(run.stdout).toMatch(/\[1\/2\] done +.*a\.wav/);
      expect(run.stdout).toMatch(/\[2\/2\] done +.*b\.wav/);
      expect(run.stdout).toMatch(/-> .*clean[\\/]a\.trimmed\.wav/);
      expect(run.stdout).toMatch(/3\.5 s -> 2\.\d s \(3\d\.\d% removed, 1 cut\)/);
      expect(run.stdout).toMatch(/2 of 2 files done/);
      expect(await listAll(out)).toEqual(['a.trimmed.wav', 'b.trimmed.wav']);
      expect(await readFile(join(dir, 'notes.txt'), 'utf8')).toBe('not audio');
    });

    it('skips results that exist, and --force redoes them', async () => {
      const dir = await tmp.make();
      await writeWav(join(dir, 'a.wav'), talk());
      await writeWav(join(dir, 'b.wav'), talk());
      const out = join(dir, 'clean');
      expect((await cli(['batch', dir, '--out-dir', out])).code).toBe(0);
      const marker = join(out, 'a.trimmed.wav');
      const before = await sha256(marker);

      const again = await cli(['batch', dir, '--out-dir', out]);
      expect(again.code).toBe(0);
      expect(again.stdout.match(/\] skipped /g)).toHaveLength(2);
      expect(again.stdout).toContain('the result already exists (use --force to replace it)');
      expect(await sha256(marker)).toBe(before);

      await writeFile(marker, 'old');
      const forced = await cli(['batch', dir, '--out-dir', out, '--force']);
      expect(forced.code).toBe(0);
      expect(forced.stdout.match(/ done /g)).toHaveLength(2);
      expect(await sha256(marker)).toBe(before);
    });

    it('a file that fails does not stop the others, but the exit code says something failed', async () => {
      const dir = await tmp.make();
      await writeWav(join(dir, 'a.wav'), talk());
      await writeFile(join(dir, 'b-broken.wav'), GARBAGE);
      await writeWav(join(dir, 'c.wav'), talk());
      const out = join(dir, 'clean');
      const run = await cli(['batch', dir, '--out-dir', out]);
      expect(run.code).toBe(1);
      expect(run.stdout).toMatch(/\[1\/3\] done/);
      expect(run.stdout).toMatch(/\[2\/3\] FAILED +.*b-broken\.wav\n\s+invalid-audio: /);
      expect(run.stdout).toMatch(/\[3\/3\] done/);
      expect(run.stdout).toMatch(/2 of 3 files done.*1 failed/);
      expect(run.stdout).not.toMatch(MCP_ONLY_WORDS);
      expect(await listAll(out)).toEqual(['a.trimmed.wav', 'c.trimmed.wav']);
    });

    it('--stop-on-error stops at the first failure and says how many files were not processed', async () => {
      const dir = await tmp.make();
      await writeWav(join(dir, 'a.wav'), talk());
      await writeFile(join(dir, 'b-broken.wav'), GARBAGE);
      await writeWav(join(dir, 'c.wav'), talk());
      const out = join(dir, 'clean');
      const run = await cli(['batch', dir, '--out-dir', out, '--stop-on-error']);
      expect(run.code).toBe(1);
      expect(run.stdout).toContain('1 more file was not processed (stopped after an error).');
      expect(await listAll(out)).toEqual(['a.trimmed.wav']);
    });

    it('takes a list of files, and --json returns the batch result', async () => {
      const dir = await tmp.make();
      const a = await writeWav(join(dir, 'a.wav'), talk());
      const b = await writeWav(join(dir, 'b.wav'), talk());
      const run = await cliJson<{ total: number; done: number; failed: number; files: { inputPath: string; status: string; outputPath: string }[] }>([
        'batch',
        a,
        b,
        '--out-dir',
        join(dir, 'x'),
      ]);
      expect(run.code).toBe(0);
      expect(run.json).toMatchObject({ total: 2, done: 2, failed: 0 });
      expect(run.json.files.map((file) => file.inputPath)).toEqual([a, b]);
      expect(run.json.files.every((file) => file.status === 'done')).toBe(true);
    });

    it('--ext limits which files of a folder are taken', async () => {
      const dir = await tmp.make();
      await writeWav(join(dir, 'a.wav'), talk());
      await writeFile(join(dir, 'b.mp3'), GARBAGE);
      const run = await cliJson<{ total: number }>(['batch', dir, '--ext', 'wav', '--out-dir', join(dir, 'out')]);
      expect(run.code).toBe(0);
      expect(run.json.total).toBe(1);
    });

    it('reports a folder with nothing to do as an error, in command line words', async () => {
      const dir = await tmp.make();
      await writeFile(join(dir, 'notes.txt'), 'x');
      const run = await cli(['batch', dir]);
      expect(run.code).toBe(1);
      expect(run.stderr).toMatch(/^Error \(input-not-found\): No audio files/);
      expect(run.stderr).toContain('pass --ext to widen the filter');
    });

    it('flags files worth a look, in the summary', async () => {
      const dir = await tmp.make();
      await writeWav(join(dir, 'a.wav'), talk());
      await writeWav(
        join(dir, 'b-mostly-pause.wav'),
        buildMono(16000, [
          { kind: 'tone', seconds: 1 },
          { kind: 'silence', seconds: 10 },
          { kind: 'tone', seconds: 1 },
        ]),
      );
      const run = await cli(['batch', dir, '--out-dir', join(dir, 'out')]);
      expect(run.code).toBe(0);
      expect(run.stdout).toMatch(/REVIEW: high-removal/);
      expect(run.stdout).toMatch(/Worth a look \(1 file\): /);
    });
  });

  describe('presets', () => {
    it('lists presets, modes and ranges in command line words', async () => {
      const run = await cli(['presets']);
      expect(run.code).toBe(0);
      expect(run.stdout).toContain('natural-podcast (default)');
      expect(run.stdout).toContain('--threshold');
      expect(run.stdout).not.toMatch(MCP_ONLY_WORDS);
    });

    it('--json is the description the MCP tool returns', async () => {
      const run = await cliJson(['presets']);
      expect(run.code).toBe(0);
      expect(run.json).toEqual(describePresets());
      expect(run.json).toEqual(await callMcpTool('list_presets', {}));
    });
  });

  describe('doctor', () => {
    it('checks the installation and succeeds when what is always needed is there', async () => {
      const run = await cli(['doctor']);
      expect(run.code).toBe(0);
      expect(run.stdout).toContain(`silence-remover-mcp ${VERSION}`);
      expect(run.stdout).toMatch(/ok\s+Node\s+v\d+/);
      expect(run.stdout).toMatch(/ok\s+Voice model\s+.*silero-vad-16k\.bin \(sha256 [0-9a-f]{12}\.\.\.\)/);
      expect(run.stdout).toMatch(/info\s+Network\s+none: this package makes no network requests and sends no telemetry/);
    });

    it('--json gives a report a program can read', async () => {
      const run = await cliJson<{
        version: string;
        node: { ok: boolean };
        voiceModel: { ok: boolean; sha256: string };
        ffmpeg: { ok: boolean };
        memory: { limitBytes: number; limitFrom: string };
        network: string;
      }>(['doctor']);
      expect(run.code).toBe(0);
      expect(run.json.version).toBe(VERSION);
      expect(run.json.node.ok).toBe(true);
      expect(run.json.voiceModel).toMatchObject({ ok: true });
      expect(run.json.voiceModel.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(run.json.ffmpeg.ok).toBe(hasFfmpeg);
      expect(run.json.memory.limitFrom).toBe('default');
    });

    it('ffmpeg missing is a warning with the way to fix it, not a failure: WAV files work without it', async () => {
      const dir = await tmp.make();
      const run = await cli(['doctor'], { env: { MEDIAWISP_FFMPEG: join(dir, 'nope') } });
      expect(run.code).toBe(0);
      expect(run.stdout).toMatch(/warn\s+ffmpeg\s+/);
      expect(run.stdout).toContain('WAV files work without ffmpeg. For other formats install it:');
    });

    it('shows a memory limit set through the environment', async () => {
      const run = await cliJson<{ memory: { limitBytes: number; limitFrom: string } }>(['doctor'], { env: { MEDIAWISP_MAX_MEMORY_MB: '512' } });
      expect(run.json.memory).toEqual({ totalBytes: expect.any(Number), limitBytes: 512 * 1024 * 1024, limitFrom: 'MEDIAWISP_MAX_MEMORY_MB' });
    });
  });

  describe('the MCP server through the command', () => {
    const initialize = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    };

    async function handshake(args: string[]): Promise<{ code: number; lines: string[]; stderr: string }> {
      const rig = makeRig();
      const done = runCli(args, rig.io);
      rig.stdin.write(`${JSON.stringify(initialize)}\n`);
      await vi.waitFor(() => expect(rig.stdout.text).toContain('\n'), { timeout: 15_000 });
      rig.stdin.end();
      const code = await done;
      return { code, lines: rig.stdout.text.split('\n').filter(Boolean), stderr: rig.stderr.text };
    }

    it.each([[['mcp']], [[]]])('answers the initialize request with the server description and stops when the client closes stdin: %j', async (args) => {
      const run = await handshake(args);
      expect(run.code).toBe(0);
      expect(run.lines).toHaveLength(1);
      const response = JSON.parse(run.lines[0]!) as { id: number; result: { serverInfo: { name: string; version: string }; instructions: string } };
      expect(response.id).toBe(1);
      expect(response.result.serverInfo).toMatchObject({ name: SERVER_NAME, version: VERSION });
      expect(response.result.instructions).toMatch(/analyze_silence/);
      expect(run.stderr).toBe('');
    });

    it('in a terminal it says what it is waiting for, and a signal stops it cleanly', async () => {
      const controller = new AbortController();
      const rig = makeRig({ stdinTty: true, signal: controller.signal });
      const done = runCli(['mcp'], rig.io);
      await vi.waitFor(() => expect(rig.stderr.text).toContain('waiting for an MCP client'), { timeout: 15_000 });
      expect(rig.stderr.text).toContain('This is not meant to be used by hand');
      expect(rig.stdout.text).toBe('');
      controller.abort();
      expect(await done).toBe(0);
    });
  });
});

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** What an AI tool would get from the MCP server for the same call. */
async function callMcpTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const app = createMcpApp({ progressIntervalMs: 0, log: () => undefined });
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([app.server.connect(serverSide), client.connect(clientSide)]);
  try {
    await client.listTools();
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).not.toBe(true);
    return result.structuredContent as Record<string, unknown>;
  } finally {
    app.shutdown();
    await client.close();
  }
}
