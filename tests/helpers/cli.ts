import { PassThrough, Writable } from 'node:stream';
import { runCli } from '@/cli/run';
import type { CliIo } from '@/cli/commands';

/** A stream that keeps what is written to it, and can react to each write (to cancel at a chosen moment). */
export class Sink extends Writable {
  text = '';
  isTTY: boolean | undefined;
  columns: number | undefined;
  onWrite: ((text: string) => void) | undefined;

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    const text = chunk.toString();
    this.text += text;
    this.onWrite?.(text);
    done();
  }
}

export interface RunOptions {
  /** stderr is a terminal: the progress line is shown. */
  tty?: boolean;
  /** stdin is a terminal (a person typed the command) rather than a pipe (an AI tool started it). */
  stdinTty?: boolean;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Called for every write to stderr. */
  onStderr?: (text: string) => void;
}

export interface Rig {
  io: CliIo;
  stdin: PassThrough & { isTTY?: boolean };
  stdout: Sink;
  stderr: Sink;
}

/**
 * The streams and environment a command runs against. The environment is deliberately small (only PATH), so a developer's own
 * MEDIAWISP_* variables cannot change what a test sees.
 */
export function makeRig(options: RunOptions = {}): Rig {
  const stdout = new Sink();
  const stderr = new Sink();
  stderr.isTTY = options.tty === true ? true : undefined;
  stderr.columns = options.tty === true ? 100 : undefined;
  stderr.onWrite = options.onStderr;
  const stdin: PassThrough & { isTTY?: boolean } = new PassThrough();
  if (options.stdinTty) stdin.isTTY = true;
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '', ...options.env };
  return { io: { stdin, stdout, stderr, env, signal: options.signal }, stdin, stdout, stderr };
}

export interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs `silence-remover-mcp <args>` in-process and returns the exit code and everything it printed. */
export async function cli(args: readonly string[], options: RunOptions = {}): Promise<CliRun> {
  const rig = makeRig(options);
  const code = await runCli(args, rig.io);
  return { code, stdout: rig.stdout.text, stderr: rig.stderr.text };
}

/** The same, for commands whose output is JSON. */
export async function cliJson<T = Record<string, unknown>>(args: readonly string[], options: RunOptions = {}): Promise<CliRun & { json: T }> {
  const result = await cli([...args, '--json'], options);
  return { ...result, json: JSON.parse(result.stdout) as T };
}
