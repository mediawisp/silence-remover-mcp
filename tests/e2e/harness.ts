import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach } from 'vitest';

/** The built executable under test. */
export const CLI = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));

if (!existsSync(CLI)) throw new Error('dist/cli.js does not exist. Run "npm run build" first ("npm run test:e2e" does it for you).');

/** What a program run to the end printed. */
export interface Finished {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface Started {
  child: ChildProcess;
  output: { stdout: string; stderr: string };
  finished: Promise<Finished>;
}

const children = new Set<ChildProcess>();

afterEach(() => {
  // A test that failed half way must not leave servers behind.
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  children.clear();
});

/** The environment a program gets: PATH (to find ffmpeg) and nothing of the developer's own MEDIAWISP_* settings. */
export function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  return { ...getDefaultEnvironment(), PATH: process.env.PATH ?? '', ...extra };
}

/** How to start the program: extra flags for node itself, and optionally a launcher (a sandbox) that the whole command line runs inside. */
export interface Launch {
  /** Flags for node, before the script (`--import`, `--permission`, ...). */
  nodeArgs?: string[];
  /** Run this script instead of the build in this folder (the copy installed from the packed tarball). */
  cli?: string;
  /** A command line to put in front of node, e.g. `['sandbox-exec', '-p', profile]`: node and its arguments are appended. */
  wrap?: string[];
}

/** The command and argument list that start `dist/cli.js <args>`. */
export function commandLine(args: string[], launch: Launch = {}): { command: string; args: string[] } {
  const node = [process.execPath, ...(launch.nodeArgs ?? []), launch.cli ?? CLI, ...args];
  const [command, ...rest] = launch.wrap && launch.wrap.length > 0 ? [...launch.wrap, ...node] : node;
  return { command: command!, args: rest };
}

/** Starts `node dist/cli.js <args>` as a separate process. */
export function start(args: string[], options: Launch & { env?: Record<string, string>; stdin?: 'pipe' | 'ignore' } = {}): Started {
  const line = commandLine(args, options);
  const child = spawn(line.command, line.args, { env: cleanEnv(options.env), stdio: [options.stdin ?? 'ignore', 'pipe', 'pipe'] });
  children.add(child);
  const output = { stdout: '', stderr: '' };
  child.stdout!.on('data', (chunk: Buffer) => (output.stdout += chunk.toString()));
  child.stderr!.on('data', (chunk: Buffer) => (output.stderr += chunk.toString()));
  const finished = new Promise<Finished>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, ...output }));
  });
  return { child, output, finished };
}

/** Runs `node dist/cli.js <args>` to the end. */
export async function run(args: string[], options: Launch & { env?: Record<string, string> } = {}): Promise<Finished> {
  return start(args, options).finished;
}

export interface Connected {
  client: Client;
  transport: StdioClientTransport;
  /** Errors the client saw: a line on stdout that was not valid protocol shows up here. */
  errors: Error[];
  stderr: () => string;
}

const open: Connected[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((connection) => connection.client.close().catch(() => undefined)));
});

/** A real MCP client (the official SDK) that starts the built server over stdio, exactly as an AI tool does. */
export async function connect(options: Launch & { args?: string[]; env?: Record<string, string> } = {}): Promise<Connected> {
  const line = commandLine(options.args ?? [], options);
  const transport = new StdioClientTransport({ command: line.command, args: line.args, env: cleanEnv(options.env), stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const client = new Client({ name: 'e2e-client', version: '0.0.0' });
  const errors: Error[] = [];
  client.onerror = (error) => errors.push(error);
  const connection: Connected = { client, transport, errors, stderr: () => stderr };
  open.push(connection);
  await client.connect(transport);
  // The client validates every structured result against the tool's output schema, but only for tools it has listed.
  await client.listTools();
  return connection;
}

export const textOf = (result: CallToolResult): string =>
  result.content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .filter(Boolean)
    .join('\n');

/** Calls a tool and requires success. */
export async function call(connection: Connected, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = (await connection.client.callTool({ name, arguments: args })) as CallToolResult;
  if (result.isError) throw new Error(`${name} failed: ${textOf(result)}`);
  return result.structuredContent as Record<string, unknown>;
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether a process with this id is still alive. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
