/**
 * Runs one job at a time.
 *
 * A recording is held in memory while it is processed, and the engine's memory check is per file: it cannot know that another
 * job is holding an hour of audio too. An agent that calls several tools in parallel (or two agents sharing one server) would
 * otherwise multiply the peak. Jobs wait their turn instead; waiting costs a few seconds, running out of memory costs the process.
 */
export class JobQueue {
  private tail: Promise<void> = Promise.resolve();
  private active = 0;

  /** Jobs running or waiting. */
  get size(): number {
    return this.active;
  }

  /** Resolves once every job queued so far has finished (successfully or not). */
  idle(): Promise<void> {
    return this.tail;
  }

  /** Runs `task` after every job queued before it has finished. A job whose signal aborted while it waited never starts. */
  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    this.active += 1;
    const result = this.tail.then(() => {
      signal?.throwIfAborted();
      return task();
    });
    const finished = (): void => {
      this.active -= 1;
    };
    // `tail` must never reject, or one failed job would fail everything queued behind it.
    this.tail = result.then(finished, finished);
    return result;
  }
}
