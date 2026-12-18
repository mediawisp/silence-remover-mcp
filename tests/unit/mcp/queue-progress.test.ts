import { describe, expect, it } from 'vitest';
import type { ProgressEvent } from '@/engine';
import { JobQueue } from '@/mcp/queue';
import { ANALYZE_BANDS, PROGRESS_TOTAL, REMOVE_BANDS, createProgress } from '@/mcp/progress';

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('JobQueue', () => {
  it('runs jobs one at a time, in the order they were queued', async () => {
    const queue = new JobQueue();
    const log: string[] = [];
    let running = 0;
    let overlapped = false;
    const job = (name: string, ticks: number) => async () => {
      running += 1;
      if (running > 1) overlapped = true;
      log.push(`start ${name}`);
      for (let i = 0; i < ticks; i += 1) await tick();
      log.push(`end ${name}`);
      running -= 1;
      return name;
    };
    const results = await Promise.all([queue.run(job('a', 5)), queue.run(job('b', 1)), queue.run(job('c', 3))]);
    expect(results).toEqual(['a', 'b', 'c']);
    expect(overlapped).toBe(false);
    expect(log).toEqual(['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
  });

  it('keeps going after a job fails: the failure goes to its caller only', async () => {
    const queue = new JobQueue();
    const first = queue.run(async () => {
      throw new Error('boom');
    });
    const second = queue.run(async () => 'fine');
    await expect(first).rejects.toThrow('boom');
    await expect(second).resolves.toBe('fine');
    expect(queue.size).toBe(0);
  });

  it('counts running and waiting jobs', async () => {
    const queue = new JobQueue();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = queue.run(() => gate);
    const second = queue.run(async () => undefined);
    expect(queue.size).toBe(2);
    release();
    await Promise.all([first, second]);
    expect(queue.size).toBe(0);
    await expect(queue.idle()).resolves.toBeUndefined();
  });

  it('never starts a job whose signal aborted while it waited', async () => {
    const queue = new JobQueue();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const controller = new AbortController();
    let started = false;
    const first = queue.run(() => gate);
    const waiting = queue.run(async () => {
      started = true;
    }, controller.signal);
    const behind = queue.run(async () => 'next');
    controller.abort();
    release();
    await first;
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    await expect(behind).resolves.toBe('next');
    expect(started).toBe(false);
  });

  it('idle() resolves only after the last queued job has finished', async () => {
    const queue = new JobQueue();
    let done = false;
    void queue.run(async () => {
      await tick();
      await tick();
      done = true;
    });
    await queue.idle();
    expect(done).toBe(true);
  });
});

describe('createProgress', () => {
  const collect = (bands = REMOVE_BANDS, interval = 0, now?: () => number) => {
    const sent: { progress: number; total: number; message: string }[] = [];
    const report = createProgress((progress, total, message) => sent.push({ progress, total, message }), bands, interval, now);
    return { sent, report };
  };
  const event = (stage: ProgressEvent['stage'], fraction: number | null, extra: Partial<ProgressEvent> = {}): ProgressEvent => ({ stage, fraction, ...extra });

  it('maps every stage into its own part of the bar, on a 0..1000 scale', () => {
    const { sent, report } = collect();
    report(event('decoding', null)); // ffmpeg at work: no fraction, the stage starts at the beginning of its part
    report(event('reading', 1)); // end of the reading part
    report(event('detecting', 0)); // the same point again: not forward, so not sent
    report(event('detecting', 0.5));
    report(event('detecting', 1));
    report(event('writing', 0.5));
    report(event('encoding', 1));
    expect(sent.map((s) => s.progress)).toEqual([0, 160, 480, 800, 875, 1000]);
    expect(sent.every((s) => s.total === PROGRESS_TOTAL)).toBe(true);
  });

  it('only ever moves forward, however the engine reports', () => {
    const { sent, report } = collect();
    report(event('detecting', 0.5));
    report(event('detecting', 0.2)); // behind: dropped
    report(event('reading', 1)); // an earlier stage again: dropped
    report(event('detecting', 0.5)); // equal: dropped
    report(event('detecting', 0.6));
    const values = sent.map((s) => s.progress);
    expect(values).toEqual([...values].sort((a, b) => a - b));
    expect(new Set(values).size).toBe(values.length);
    expect(values).toHaveLength(2);
  });

  it('throttles to the interval but always lets the final update through', () => {
    let clock = 1000;
    const { sent, report } = collect(REMOVE_BANDS, 250, () => clock);
    report(event('detecting', 0.1)); // first: sent
    clock += 100;
    report(event('detecting', 0.2)); // too soon
    clock += 100;
    report(event('detecting', 0.3)); // still within 250 ms of the first
    expect(sent).toHaveLength(1);
    clock += 100;
    report(event('detecting', 0.4)); // 300 ms later
    expect(sent).toHaveLength(2);
    clock += 1;
    report(event('encoding', 1)); // the last update is never held back
    expect(sent.at(-1)?.progress).toBe(PROGRESS_TOTAL);
  });

  it('uses the stage name as the message unless the engine gave one', () => {
    const { sent, report } = collect();
    report(event('decoding', null));
    report(event('detecting', 0.5, { message: 'custom text' }));
    expect(sent[0]?.message).toBe('Decoding with ffmpeg');
    expect(sent[1]?.message).toBe('custom text');
  });

  it('spreads the bar over every file of a batch', () => {
    const { sent, report } = collect();
    const file = (index: number) => ({ index, count: 4, name: `f${index}.wav` });
    report(event('detecting', 0.5, { file: file(0) }));
    report(event('encoding', 1, { file: file(0) }));
    report(event('detecting', 0.5, { file: file(1) }));
    report(event('encoding', 1, { file: file(3) }));
    expect(sent.map((s) => s.progress)).toEqual([120, 250, 370, 1000]);
  });

  it('does nothing without a sink (the caller sent no progress token)', () => {
    const report = createProgress(null, ANALYZE_BANDS);
    expect(() => report(event('detecting', 0.5))).not.toThrow();
  });

  it('never lets a failing sink break the job', () => {
    const report = createProgress(
      () => {
        throw new Error('connection closed');
      },
      ANALYZE_BANDS,
      0,
    );
    expect(() => report(event('detecting', 0.5))).not.toThrow();
  });
});
