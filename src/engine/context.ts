import { defaultMemoryLimitBytes } from './memory';

export type Stage = 'reading' | 'decoding' | 'detecting' | 'writing' | 'encoding';

/** What each stage is doing, in words for a progress line. */
export const STAGE_TEXT: Record<Stage, string> = {
  decoding: 'Decoding with ffmpeg',
  reading: 'Reading the audio',
  detecting: 'Looking for silence',
  writing: 'Writing the result',
  encoding: 'Encoding the result',
};

export interface ProgressEvent {
  stage: Stage;
  /** 0..1 within the stage, or `null` when the stage has no measurable progress (ffmpeg at work). */
  fraction: number | null;
  message?: string;
  /** Set by batch runs: which file this event belongs to. */
  file?: { index: number; count: number; name: string };
}

/** What every engine entry point accepts besides its own arguments. All of it is optional. */
export interface EngineContext {
  /** Aborting stops the work at the next block, removes temporary files and rejects with a "cancelled" error. */
  signal?: AbortSignal | undefined;
  onProgress?: ((event: ProgressEvent) => void) | undefined;
  /** Upper bound for the memory one file may need; defaults to 40 % of the RAM (see `MEDIAWISP_MAX_MEMORY_MB`). */
  maxMemoryBytes?: number | undefined;
  /** Environment used to find ffmpeg; defaults to the process environment. */
  env?: NodeJS.ProcessEnv | undefined;
}

export interface ResolvedContext {
  signal: AbortSignal | undefined;
  maxMemoryBytes: number;
  env: NodeJS.ProcessEnv;
  report(stage: Stage, fraction: number | null, message?: string): void;
  /** Hands control back to the event loop (so progress notifications and cancellation get through) and honours the abort signal. */
  yieldToHost(): Promise<void>;
}

export function resolveContext(context: EngineContext = {}): ResolvedContext {
  const { signal, onProgress } = context;
  const env = context.env ?? process.env;
  return {
    signal,
    maxMemoryBytes: context.maxMemoryBytes ?? defaultMemoryLimitBytes(env),
    env,
    report: (stage, fraction, message) => {
      if (!onProgress) return;
      const event: ProgressEvent = { stage, fraction: fraction === null ? null : Math.min(1, Math.max(0, fraction)) };
      if (message !== undefined) event.message = message;
      onProgress(event);
    },
    yieldToHost: async () => {
      signal?.throwIfAborted();
      await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
      signal?.throwIfAborted();
    },
  };
}
