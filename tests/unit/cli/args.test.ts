import { describe, expect, it } from 'vitest';
import {
  COMMON_FLAGS,
  DETECTION_FLAGS,
  UsageError,
  bitrate,
  detectionOptions,
  edlFormatOf,
  joinNegativeNumbers,
  maxCuts,
  maxMemoryBytes,
  outputFormat,
  parse,
  toInteger,
  toNumber,
} from '@/cli/args';

const FLAGS = { ...DETECTION_FLAGS, ...COMMON_FLAGS, output: { type: 'string', short: 'o' } } as const;

describe('joinNegativeNumbers', () => {
  it('joins a numeric flag with the negative number after it, which util.parseArgs would refuse', () => {
    expect(joinNegativeNumbers(['--threshold', '-40'])).toEqual(['--threshold=-40']);
    expect(joinNegativeNumbers(['--threshold', '-40.5', 'a.wav'])).toEqual(['--threshold=-40.5', 'a.wav']);
    expect(joinNegativeNumbers(['--threshold', '-.5'])).toEqual(['--threshold=-.5']);
    expect(joinNegativeNumbers(['a.wav', '--min-silence', '-5', '--padding', '-1'])).toEqual(['a.wav', '--min-silence=-5', '--padding=-1']);
  });

  it('leaves everything else exactly as typed', () => {
    for (const argv of [
      ['--threshold=-40'],
      ['--threshold', '40'],
      ['--threshold'],
      ['--preset', '-x'],
      ['--output', '-5.wav'],
      ['-q', 'a.wav'],
      ['--threshold', '-abc'],
      ['--json', '-40'],
    ]) {
      expect(joinNegativeNumbers(argv)).toEqual(argv);
    }
  });

  it('does not touch anything after "--": from there on every word is a file name', () => {
    expect(joinNegativeNumbers(['--', '--threshold', '-40'])).toEqual(['--', '--threshold', '-40']);
    expect(joinNegativeNumbers(['-q', '--threshold', '-40', '--', '--padding', '-3'])).toEqual(['-q', '--threshold=-40', '--', '--padding', '-3']);
  });

  it('works end to end with the parser', () => {
    expect(parse(['--threshold', '-40', 'a.wav'], FLAGS)).toMatchObject({ values: { threshold: '-40' }, positionals: ['a.wav'] });
  });
});

describe('parse', () => {
  it('reads flags, short flags and positionals', () => {
    const { values, positionals } = parse(['a.wav', '-q', '-o', 'out.wav', '--preset', 'tight-narration', '--no-trim-head'], FLAGS);
    expect(values).toMatchObject({ quiet: true, output: 'out.wav', preset: 'tight-narration', 'no-trim-head': true });
    expect(positionals).toEqual(['a.wav']);
  });

  it('turns every mistake into a one-line UsageError', () => {
    expect(() => parse(['--bogus'], FLAGS)).toThrow(new UsageError("Unknown option '--bogus'."));
    expect(() => parse(['--threshold'], FLAGS)).toThrow(UsageError);
    expect(() => parse(['--json=yes'], FLAGS)).toThrow(UsageError);
    for (const argv of [['--bogus'], ['--threshold'], ['--json=yes'], ['-z']]) {
      try {
        parse(argv, FLAGS);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(UsageError);
        expect((error as Error).message).not.toContain('\n');
      }
    }
  });
});

describe('number flags', () => {
  it('accepts numbers and says which flag was wrong otherwise', () => {
    expect(toNumber('threshold', undefined)).toBeUndefined();
    expect(toNumber('threshold', '-40')).toBe(-40);
    expect(toNumber('threshold', '0.5')).toBe(0.5);
    expect(toNumber('threshold', '1e3')).toBe(1000);
    for (const bad of ['abc', '', '  ', 'NaN', 'Infinity', '4 0']) {
      expect(() => toNumber('threshold', bad)).toThrow(`--threshold must be a number (got "${bad}").`);
    }
  });

  it('wants whole numbers where fractions make no sense, and checks ranges', () => {
    expect(toInteger('max-cuts', '12')).toBe(12);
    expect(toInteger('max-cuts', undefined)).toBeUndefined();
    expect(() => toInteger('max-cuts', '1.5')).toThrow('--max-cuts must be a whole number (got "1.5").');
    expect(() => toInteger('max-cuts', '-1', { min: 0, max: 10 })).toThrow('--max-cuts must be between 0 and 10 (got -1).');
    expect(() => toInteger('max-cuts', '11', { min: 0, max: 10 })).toThrow('--max-cuts must be between 0 and 10 (got 11).');
    expect(toInteger('max-cuts', '10', { min: 0, max: 10 })).toBe(10);
  });

  it('checks the cut limit, the bit rate and the memory limit', () => {
    expect(maxCuts(undefined)).toBeUndefined();
    expect(maxCuts('0')).toBe(0);
    expect(() => maxCuts('100000000')).toThrow(UsageError);
    expect(bitrate('128')).toBe(128);
    expect(bitrate(undefined)).toBeUndefined();
    expect(() => bitrate('100')).toThrow(/--bitrate must be one of .*128.* \(got 100\)/);
    expect(() => bitrate('fast')).toThrow('--bitrate must be a number (got "fast").');
    expect(maxMemoryBytes('64')).toBe(64 * 1024 * 1024);
    expect(maxMemoryBytes('64.5')).toBe(Math.floor(64.5 * 1024 * 1024));
    expect(() => maxMemoryBytes('63')).toThrow('--max-memory-mb must be at least 64 (got 63).');
    expect(() => maxMemoryBytes('lots')).toThrow('--max-memory-mb must be a number (got "lots").');
    expect(maxMemoryBytes(undefined)).toBeUndefined();
  });
});

describe('format flags', () => {
  it('accepts the four output formats, in any case and with a leading dot', () => {
    expect(outputFormat(undefined)).toBeUndefined();
    for (const [given, expected] of [
      ['wav', 'wav'],
      ['MP3', 'mp3'],
      ['.m4a', 'm4a'],
      ['flac', 'flac'],
    ] as const) {
      expect(outputFormat(given)).toBe(expected);
    }
    expect(() => outputFormat('ogg')).toThrow('--format must be wav, mp3, m4a or flac (got "ogg").');
  });

  it('accepts the two cut list formats', () => {
    expect(edlFormatOf(undefined)).toBeUndefined();
    expect(edlFormatOf('json')).toBe('json');
    expect(edlFormatOf('csv')).toBe('csv');
    expect(() => edlFormatOf('xml')).toThrow('--edl-format must be json or csv (got "xml").');
  });
});

describe('detectionOptions', () => {
  it('maps flags to engine options and sets only what was given', () => {
    expect(detectionOptions({})).toEqual({});
    const { values } = parse(
      [
        '--preset',
        'tight-narration',
        '--mode',
        'vad',
        '--operation',
        'remove',
        '--threshold',
        '-42',
        '--min-silence',
        '400',
        '--keep-pause',
        '120',
        '--padding',
        '60',
        '--fade',
        '8',
        '--vad-sensitivity',
        '0.7',
        '--no-trim-head',
        '--no-trim-tail',
      ],
      FLAGS,
    );
    expect(detectionOptions(values)).toEqual({
      preset: 'tight-narration',
      mode: 'vad',
      operation: 'remove',
      thresholdDbfs: -42,
      minSilenceMs: 400,
      retainedPauseMs: 120,
      paddingMs: 60,
      fadeMs: 8,
      vadSensitivity: 0.7,
      trimHead: false,
      trimTail: false,
    });
  });

  it('leaves the spelling of names to the engine, which knows the allowed values', () => {
    const { values } = parse(['--preset', 'nope', '--mode', 'magic'], FLAGS);
    expect(detectionOptions(values)).toEqual({ preset: 'nope', mode: 'magic' });
  });

  it('refuses a value that is not a number', () => {
    const { values } = parse(['--fade', 'long'], FLAGS);
    expect(() => detectionOptions(values)).toThrow('--fade must be a number (got "long").');
  });
});
