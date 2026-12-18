import { describe, expect, it } from 'vitest';
import { REVIEW_REMOVED_RATIO, formatSeconds, percent, reviewAdvice, reviewReasonFor, round, summarizeCuts } from '@/engine/result';

describe('formatSeconds', () => {
  it.each([
    [0.005, '5 ms'],
    [0.7, '700 ms'],
    [1, '1 s'],
    [12.34, '12.3 s'],
    [89.9, '89.9 s'],
    [90, '1 min 30 s'],
    [754, '12 min 34 s'],
    [3599, '59 min 59 s'],
    [3600, '1 h 0 min'],
    [3 * 3600 + 25 * 60 + 10, '3 h 25 min'],
  ])('writes %s seconds as %s', (seconds, text) => {
    expect(formatSeconds(seconds)).toBe(text);
  });
});

describe("review rule (the web app's, unchanged)", () => {
  const floor = (lowConfidence: boolean) => ({ lowConfidence }) as Parameters<typeof reviewReasonFor>[0];

  it('puts an unreliable noise floor first, then a large removal, otherwise nothing', () => {
    expect(REVIEW_REMOVED_RATIO).toBe(0.4);
    expect(reviewReasonFor(floor(true), 0.9)).toBe('low-confidence');
    expect(reviewReasonFor(floor(true), 0.1)).toBe('low-confidence');
    expect(reviewReasonFor(floor(false), 0.41)).toBe('high-removal');
    expect(reviewReasonFor(null, 0.41)).toBe('high-removal');
    expect(reviewReasonFor(floor(false), 0.4)).toBeNull();
    expect(reviewReasonFor(null, 0)).toBeNull();
  });

  it('says one restrained thing, and only when a review is warranted', () => {
    expect(reviewAdvice(null, 10)).toBeNull();
    expect(reviewAdvice('high-removal', 52.3)).toMatch(/^52\.3% of the recording is removed/);
    expect(reviewAdvice('low-confidence', 5)).toMatch(/noise floor estimate is uncertain/);
    for (const reason of ['high-removal', 'low-confidence'] as const) expect(reviewAdvice(reason, 50)).toContain('https://mediawisp.com/');
  });
});

describe('rounding and cut summaries', () => {
  it('rounds to a fixed number of digits', () => {
    expect(round(1.23456)).toBe(1.235);
    expect(round(1.23456, 1)).toBe(1.2);
    expect(percent(0.3456)).toBe(34.6);
  });

  it('describes cuts in seconds and tells where each one is', () => {
    const summary = summarizeCuts(
      [
        { start: 0, end: 8000 },
        { start: 16000, end: 24000 },
        { start: 40000, end: 48000 },
      ],
      48000,
      16000,
      2,
    );
    expect(summary).toEqual({
      total: 3,
      shown: 2,
      items: [
        { startSeconds: 0, endSeconds: 0.5, durationSeconds: 0.5, position: 'start' },
        { startSeconds: 1, endSeconds: 1.5, durationSeconds: 0.5, position: 'inside' },
      ],
    });
    expect(summarizeCuts([{ start: 40000, end: 48000 }], 48000, 16000, 5).items[0]?.position).toBe('end');
  });
});
