import { describe, expect, it } from 'vitest';
import { clock, fileSize, forCommandLine, renderPresets } from '@/cli/render';
import { cutsText, describePresets } from '@/engine';
import { TOP_HELP, helpFor } from '@/cli/help';
import { VERSION } from '@/version';

/** Names that only make sense to an MCP client. A person at a terminal should never read them. */
const MCP_ONLY_WORDS =
  /\b(thresholdDbfs|minSilenceMs|retainedPauseMs|paddingMs|fadeMs|vadSensitivity|outputPath|outputDir|outputFormat|edlPath|edlFormat|bitrateKbps|maxCuts|dryRun|includeFileName|trimHead|trimTail|inputPath|inputDir|needsReview|list_presets|analyze_silence|remove_silence|batch_remove_silence)\b/;

describe('forCommandLine', () => {
  it('says parameters as flags and tools as commands', () => {
    expect(forCommandLine('Use a lower thresholdDbfs, a larger minSilenceMs, or retainedPauseMs 0.')).toBe('Use a lower --threshold, a larger --min-silence, or --keep-pause 0.');
    expect(forCommandLine('Pass dryRun, outputPath and edlFormat.')).toBe('Pass --dry-run, --output and --edl-format.');
    expect(forCommandLine('use batch_remove_silence with inputDir for a whole folder')).toBe('use the "batch" command for a whole folder');
    expect(forCommandLine('Call analyze_silence first, then remove_silence or batch_remove_silence.')).toBe('Call analyze first, then remove or batch.');
    expect(forCommandLine('inputPath is a folder; give inputDir')).toBe('the input file is a folder; give the folder');
  });

  it('says "relative to the current folder" where the engine talks about the AI tool\'s working directory', () => {
    const hint = 'Use an absolute path: relative paths are resolved against the working directory of this process, which is often not the project folder.';
    expect(forCommandLine(hint)).toBe('Check the spelling. A relative path starts from the folder you are in.');
  });

  it('names the flag for the three choice settings', () => {
    expect(forCommandLine('mode must be one of threshold, auto-noise-floor, vad (got "magic").')).toBe('--mode must be one of threshold, auto-noise-floor, vad (got "magic").');
    expect(forCommandLine('preset must be one of a, b (got "x").')).toBe('--preset must be one of a, b (got "x").');
    expect(forCommandLine('operation must be one of a, b (got "x").')).toBe('--operation must be one of a, b (got "x").');
  });

  it('points the memory limit at the flag', () => {
    expect(forCommandLine('Or raise the limit with MEDIAWISP_MAX_MEMORY_MB (megabytes).')).toBe('Or raise the limit with --max-memory-mb (megabytes).');
  });

  it('leaves quoted text alone: that is where file names are', () => {
    expect(forCommandLine('"/music/dryRun.wav" has the wrong dryRun')).toBe('"/music/dryRun.wav" has the wrong --dry-run');
    expect(forCommandLine('Cannot read "thresholdDbfs.mp3" or "a b.wav": thresholdDbfs is out of range')).toBe(
      'Cannot read "thresholdDbfs.mp3" or "a b.wav": --threshold is out of range',
    );
  });

  it('does not touch words that merely contain a name', () => {
    expect(forCommandLine('myfadeMs fadeMsX')).toBe('myfadeMs fadeMsX');
  });

  it('is a no-op for text without any of it', () => {
    expect(forCommandLine('The file may be damaged, empty, or not audio at all.')).toBe('The file may be damaged, empty, or not audio at all.');
  });
});

describe('fileSize', () => {
  it('uses the unit a file manager would, and does not round a small file up to a megabyte', () => {
    expect(fileSize(0)).toBe('0 B');
    expect(fileSize(1023)).toBe('1023 B');
    expect(fileSize(1024)).toBe('1 KB');
    expect(fileSize(168_456)).toBe('165 KB');
    expect(fileSize(1024 * 1024 - 1)).toBe('1.0 MB');
    expect(fileSize(1024 * 1024)).toBe('1.0 MB');
    expect(fileSize(1.5 * 1024 * 1024)).toBe('1.5 MB');
    expect(fileSize(9.96 * 1024 * 1024)).toBe('10 MB');
    expect(fileSize(9.94 * 1024 * 1024)).toBe('9.9 MB');
    expect(fileSize(12 * 1024 * 1024)).toBe('12 MB');
    expect(fileSize(700 * 1024 * 1024)).toBe('700 MB');
    expect(fileSize(1024 ** 3 - 1)).toBe('1.00 GB');
    expect(fileSize(3 * 1024 ** 3)).toBe('3.00 GB');
  });
});

describe('clock', () => {
  it('shows positions the way an editor does', () => {
    expect(clock(0)).toBe('0:00.000');
    expect(clock(1.2345)).toBe('0:01.235');
    expect(clock(61.5)).toBe('1:01.500');
    expect(clock(599.999)).toBe('9:59.999');
    expect(clock(3600)).toBe('1:00:00.000');
    expect(clock(3661.25)).toBe('1:01:01.250');
    expect(clock(-3)).toBe('0:00.000');
  });

  it('carries into the next unit instead of showing 60 seconds', () => {
    expect(clock(59.9996)).toBe('1:00.000');
    expect(clock(3599.9996)).toBe('1:00:00.000');
  });
});

describe('cutsText', () => {
  it('is singular for exactly one', () => {
    expect(cutsText(0)).toBe('0 cuts');
    expect(cutsText(1)).toBe('1 cut');
    expect(cutsText(2)).toBe('2 cuts');
  });
});

describe('renderPresets', () => {
  const text = renderPresets(describePresets());

  it('lists every preset, mode and operation with the flag that selects it', () => {
    for (const id of ['natural-podcast', 'tight-narration', 'gentle-interview', 'threshold', 'auto-noise-floor', 'vad', 'shorten', 'remove', 'trim-ends']) {
      expect(text).toContain(id);
    }
    expect(text).toMatch(/Presets \(--preset\)/);
    expect(text).toMatch(/Detection modes \(--mode\)/);
    expect(text).toMatch(/Operations \(--operation\)/);
    expect(text).toMatch(/natural-podcast \(default\)/);
  });

  it('shows the allowed ranges under their flags', () => {
    expect(text).toMatch(/--threshold\s+-70 to -15 dBFS/);
    expect(text).toMatch(/--min-silence\s+100 to 5000 ms/);
    expect(text).toMatch(/--vad-sensitivity\s+0 to 1 \(higher keeps more soft speech\)/);
  });

  it('speaks command line, not MCP', () => {
    expect(text).not.toMatch(MCP_ONLY_WORDS);
  });

  it('points to the browser version for checking cuts', () => {
    expect(text).toContain('https://mediawisp.com/');
  });
});

describe('help', () => {
  it('names every command, and never an MCP parameter', () => {
    for (const command of ['analyze', 'remove', 'batch', 'presets', 'doctor', 'mcp']) {
      expect(TOP_HELP).toContain(command);
      const help = helpFor(command);
      expect(help, command).toBeDefined();
      expect(help).toContain(`Usage: silence-remover-mcp ${command}`);
      if (command !== 'mcp') expect(help, command).not.toMatch(MCP_ONLY_WORDS);
    }
    expect(TOP_HELP).toContain(VERSION);
    expect(helpFor('nonsense')).toBeUndefined();
  });

  it('documents the flags the commands accept', () => {
    const remove = helpFor('remove')!;
    for (const flag of ['--output', '--format', '--bitrate', '--edl', '--dry-run', '--force', '--threshold', '--mode', '--json', '--quiet', '--max-memory-mb']) {
      expect(remove).toContain(flag);
    }
    const batch = helpFor('batch')!;
    for (const flag of ['--out-dir', '--ext', '--stop-on-error', '--force']) expect(batch).toContain(flag);
  });

  it('promises no network access, and says where the browser version is', () => {
    expect(TOP_HELP).toMatch(/no network requests/);
    expect(TOP_HELP).toContain('https://mediawisp.com/');
  });
});
