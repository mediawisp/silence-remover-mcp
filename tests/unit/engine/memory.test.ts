import { describe, expect, it } from 'vitest';
import { EngineError } from '@/engine/errors';
import { BASE_BYTES, MEMORY_ENV, PCM_PEAK_FACTOR, assertMemory, checkMemory, defaultMemoryLimitBytes, formatBytes, pcmBytes } from '@/engine/memory';

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

/**
 * The largest memory (MiB) a whole read + detect + write run really used, taken from `/usr/bin/time -l` as the larger of
 * "maximum resident set size" and "peak memory footprint", on an Apple M2 Pro with Node 26.7 (see docs/performance.md).
 * Recordings are real speech looped to the length shown. If a change to the constants drops the estimate below any of
 * these with a 10 % margin, the estimate has stopped being a safe promise and this test says so.
 */
const MEASURED = [
  { run: '10 min stereo 44.1 kHz, threshold', minutes: 10, rate: 44100, channels: 2, peakMiB: 344 },
  { run: '10 min stereo 44.1 kHz, voice detection', minutes: 10, rate: 44100, channels: 2, peakMiB: 408 },
  { run: '30 min stereo 44.1 kHz, threshold', minutes: 30, rate: 44100, channels: 2, peakMiB: 755 },
  { run: '30 min stereo 44.1 kHz, voice detection', minutes: 30, rate: 44100, channels: 2, peakMiB: 817 },
  { run: '60 min stereo 44.1 kHz, threshold', minutes: 59.92, rate: 44100, channels: 2, peakMiB: 1322 },
  { run: '60 min stereo 44.1 kHz, voice detection', minutes: 59.92, rate: 44100, channels: 2, peakMiB: 1378 },
  { run: '60 min mono 16 kHz, threshold', minutes: 59.92, rate: 16000, channels: 1, peakMiB: 319 },
  { run: '60 min mono 16 kHz, voice detection', minutes: 59.92, rate: 16000, channels: 1, peakMiB: 319 },
  { run: '60 min mono 48 kHz, threshold', minutes: 59.92, rate: 48000, channels: 1, peakMiB: 803 },
  { run: '60 min mono 48 kHz, voice detection', minutes: 59.92, rate: 48000, channels: 1, peakMiB: 822 },
  { run: '30 min stereo MP3 through ffmpeg, threshold', minutes: 30, rate: 44100, channels: 2, peakMiB: 688 },
  { run: '30 min stereo MP3 through ffmpeg, voice detection', minutes: 30, rate: 44100, channels: 2, peakMiB: 772 },
];

describe('memory estimate', () => {
  it.each(MEASURED)('covers the measured peak of: $run (with a 10 % margin)', ({ minutes, rate, channels, peakMiB }) => {
    const check = checkMemory({ frames: Math.round(minutes * 60 * rate), channels, sampleRate: rate }, 64 * GIB);
    expect(check.peakBytes).toBeGreaterThanOrEqual(peakMiB * MIB * 1.1);
  });

  it('is not wildly pessimistic either: within 2x of every measurement', () => {
    for (const { minutes, rate, channels, peakMiB } of MEASURED) {
      const check = checkMemory({ frames: Math.round(minutes * 60 * rate), channels, sampleRate: rate }, 64 * GIB);
      expect(check.peakBytes).toBeLessThan(peakMiB * MIB * 2);
    }
  });

  it('counts decoded audio as 32-bit samples per channel', () => {
    expect(pcmBytes(44100, 2)).toBe(44100 * 2 * 4);
    expect(pcmBytes(10.2, 1)).toBe(11 * 4);
    const check = checkMemory({ frames: 1_000_000, channels: 2, sampleRate: 48000 }, 1 * GIB);
    expect(check.pcmBytes).toBe(8_000_000);
    expect(check.peakBytes).toBe(Math.round(BASE_BYTES + 8_000_000 * PCM_PEAK_FACTOR));
  });

  it('reports how many minutes fit, consistently with the check itself', () => {
    const limit = 2 * GIB;
    const fits = checkMemory({ frames: 1, channels: 2, sampleRate: 44100 }, limit).maxMinutes;
    expect(fits).toBeGreaterThan(60);
    const at = (minutes: number) => checkMemory({ frames: minutes * 60 * 44100, channels: 2, sampleRate: 44100 }, limit).ok;
    expect(at(fits)).toBe(true);
    expect(at(fits + 1)).toBe(false);
  });
});

describe('assertMemory', () => {
  it('lets a recording that fits through and returns the check', () => {
    const check = assertMemory({ frames: 44100 * 60, channels: 2, sampleRate: 44100 }, 2 * GIB);
    expect(check.ok).toBe(true);
  });

  it('refuses one that does not, with numbers, a way to split the file and the setting to raise', () => {
    let error: unknown;
    try {
      assertMemory({ frames: 44100 * 3600 * 3, channels: 2, sampleRate: 44100 }, 1 * GIB);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(EngineError);
    const failure = error as EngineError;
    expect(failure.code).toBe('too-large');
    expect(failure.message).toMatch(/needs about \d+(\.\d)? GB of memory/);
    expect(failure.message).toMatch(/more than the 1\.0 GB allowed/);
    expect(failure.message).toMatch(/about \d+ minutes fit/);
    expect(failure.hint).toMatch(/ffmpeg -i input\.wav -f segment -segment_time \d+/);
    expect(failure.hint).toContain(MEMORY_ENV);
  });
});

describe('defaultMemoryLimitBytes', () => {
  it('honours MEDIAWISP_MAX_MEMORY_MB', () => {
    expect(defaultMemoryLimitBytes({ [MEMORY_ENV]: '3000' })).toBe(3000 * MIB);
    expect(defaultMemoryLimitBytes({ [MEMORY_ENV]: '64' })).toBe(64 * MIB);
  });

  it.each(['', 'abc', '-5', '10', '0', 'NaN', 'Infinity'])('ignores the unusable value %j and falls back to a sane default', (value) => {
    const limit = defaultMemoryLimitBytes({ [MEMORY_ENV]: value });
    expect(limit).toBeGreaterThanOrEqual(1 * GIB);
    expect(limit).toBeLessThanOrEqual(8 * GIB);
  });

  it('stays between 1 and 8 GB by default', () => {
    const limit = defaultMemoryLimitBytes({});
    expect(limit).toBeGreaterThanOrEqual(1 * GIB);
    expect(limit).toBeLessThanOrEqual(8 * GIB);
  });
});

describe('formatBytes', () => {
  it('uses MB below a gigabyte and GB above', () => {
    expect(formatBytes(512 * MIB)).toBe('512 MB');
    expect(formatBytes(1536 * MIB)).toBe('1.5 GB');
    expect(formatBytes(10)).toBe('1 MB');
  });
});
