import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { liveTempCount } from '@/engine/paths';
import { startStdioServer, type RunningServer } from '@/mcp/server';
import { VERSION } from '@/version';
import { listAll, useTempDirs } from '../../helpers/env';
import { buildMono } from '../../helpers/signals';
import { writeWav } from '../../helpers/wavfile';

const tmp = useTempDirs();

/* eslint-disable @typescript-eslint/no-explicit-any -- JSON-RPC messages are plain JSON; the tests assert on their shape. */
interface Rpc {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  result?: Record<string, any>;
  error?: { code: number; message: string };
  params?: Record<string, any>;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/** The server on in-memory pipes, driven the way a host drives it: JSON lines in, JSON lines out. */
async function startRig() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const raw: string[] = [];
  const messages: Rpc[] = [];
  let buffer = '';
  const waiters: (() => void)[] = [];
  stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      raw.push(line);
      try {
        messages.push(JSON.parse(line) as Rpc);
      } catch {
        messages.push({});
      }
    }
    for (const wake of waiters.splice(0)) wake();
  });
  const server: RunningServer = await startStdioServer({ stdin, stdout, log: () => undefined, graceMs: 3000, progressIntervalMs: 0 });
  rigs.push({ server, stdin });

  const send = (message: object): void => void stdin.write(`${JSON.stringify(message)}\n`);
  const waitFor = async (predicate: (message: Rpc) => boolean, timeoutMs = 10000): Promise<Rpc> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = messages.find(predicate);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`timed out; stdout so far:\n${raw.join('\n')}`);
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
  };
  const request = async (id: number, method: string, params: object = {}): Promise<Rpc> => {
    send({ jsonrpc: '2.0', id, method, params });
    return waitFor((message) => message.id === id);
  };
  const handshake = async (): Promise<Rpc> => {
    const reply = await request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rig', version: '0' } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return reply;
  };
  return { stdin, stdout, raw, messages, send, request, handshake, waitFor, server };
}

const rigs: { server: RunningServer; stdin: PassThrough }[] = [];
afterEach(async () => {
  for (const { server, stdin } of rigs.splice(0)) {
    stdin.end();
    await server.closed;
  }
});

describe('serving over stdin and stdout', () => {
  it('answers the standard handshake, and writes nothing but protocol messages to stdout', async () => {
    const rig = await startRig();
    const init = await rig.handshake();
    expect(init.result?.serverInfo).toMatchObject({ name: 'silence-remover-mcp', version: VERSION });
    expect(init.result?.instructions).toContain('analyze_silence first');

    const list = await rig.request(2, 'tools/list');
    expect(list.result?.tools).toHaveLength(4);
    const presets = await rig.request(3, 'tools/call', { name: 'list_presets', arguments: {} });
    expect(presets.result?.structuredContent.presets).toHaveLength(3);
    const unknown = await rig.request(4, 'tools/call', { name: 'no_such_tool', arguments: {} });
    expect(unknown.result?.isError ?? unknown.error).toBeTruthy();

    // Every line is a JSON-RPC message; a stray log line here would break a real host.
    expect(rig.raw.length).toBeGreaterThanOrEqual(4);
    for (const line of rig.raw) expect(JSON.parse(line).jsonrpc, line).toBe('2.0');
  });

  it('carries on after a line that is not JSON', async () => {
    const rig = await startRig();
    await rig.handshake();
    rig.stdin.write('this is not json at all\n');
    rig.stdin.write('{"jsonrpc":"2.0","id":9,"method":"tools/list" \n'); // truncated
    const reply = await rig.request(10, 'tools/list');
    expect(reply.result?.tools).toHaveLength(4);
  });

  it('shuts down when the host goes away (stdin ends), and the process is free to exit', async () => {
    const rig = await startRig();
    await rig.handshake();
    rig.stdin.end();
    await rig.server.closed;
  });

  it('stops a running job when the host goes away, removes its temporary files, and writes no result', async () => {
    const dir = await tmp.make();
    const input = await writeWav(
      join(dir, 'long.wav'),
      buildMono(16000, [
        { kind: 'noise', seconds: 120, amp: 0.05 },
        { kind: 'silence', seconds: 2 },
        { kind: 'noise', seconds: 120, amp: 0.05, seed: 3 },
      ]),
    );
    const scratch = await tmp.scratch();
    const rig = await startRig();
    await rig.handshake();
    rig.send({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'remove_silence', arguments: { inputPath: input, mode: 'vad' }, _meta: { progressToken: 'p1' } },
    });
    // Somewhere in the middle of voice detection...
    await rig.waitFor((message) => message.method === 'notifications/progress' && (message.params?.progress ?? 0) >= 300);
    const gone = Date.now();
    rig.stdin.end(); // ...the host quits.
    await rig.server.closed;

    expect(Date.now() - gone).toBeLessThan(2500);
    expect(await listAll(dir)).toEqual(['long.wav']);
    expect(await listAll(scratch)).toEqual([]);
    expect(liveTempCount()).toBe(0);
    // Nobody is listening for the result any more.
    expect(rig.messages.some((message) => message.id === 5)).toBe(false);
  });

  it('closes when the host closes the pipe it reads from', async () => {
    const rig = await startRig();
    await rig.handshake();
    rig.stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    await rig.server.closed;
  });

  it('can be closed from the inside as well', async () => {
    const rig = await startRig();
    await rig.handshake();
    await rig.server.close();
    await rig.server.closed;
  });
});
