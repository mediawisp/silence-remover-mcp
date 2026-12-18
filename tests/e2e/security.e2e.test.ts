import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { PcmSource } from '@/core/audio';
import { describePresets } from '@/engine';
import { VERSION } from '@/version';
import { hasFfmpeg, listAll, transcode, useTempDirs } from '../helpers/env';
import { buildMono } from '../helpers/signals';
import { writeWav } from '../helpers/wavfile';
import { call, connect, run, type Connected, type Launch } from './harness';

/**
 * The security claims of this package, checked on the BUILT program (`dist/`) and on the packed tarball, in five independent ways:
 *
 *   1. a tripwire preloaded into node (support/trap.mjs) that records and refuses network use and unexpected processes;
 *   2. an operating-system jail with no network at all (macOS sandbox-exec, Linux unshare) around the whole program;
 *   3. Node's own permission model, with read/write access to exactly the folders involved and no child processes;
 *   4. Node with code generation from strings turned off (no eval, no `new Function`);
 *   5. an inspection of what is actually shipped: the bundle's imports, the packed file list, the installed copy.
 *
 * The static side (what the source code may contain) is tests/unit/security-static.test.ts.
 */

const tmp = useTempDirs();
const exec = promisify(execFile);
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TRAP = fileURLToPath(new URL('./support/trap.mjs', import.meta.url));

/* ---------------------------------------------------------------------------------------------- */
/* Fixtures and flows                                                                              */
/* ---------------------------------------------------------------------------------------------- */

const talk = (): PcmSource =>
  buildMono(16000, [
    { kind: 'noise', seconds: 1.2, amp: 0.05, seed: 3 },
    { kind: 'silence', seconds: 1.6 },
    { kind: 'noise', seconds: 1.4, amp: 0.05, seed: 5 },
    { kind: 'silence', seconds: 1 },
    { kind: 'noise', seconds: 1, amp: 0.05, seed: 9 },
  ]);

interface Fixture {
  /** WAV files only: everything that needs no other program. */
  data: string;
  /** An MP3 (needs ffmpeg); only when ffmpeg is installed. */
  media: string | null;
  out: string;
  wav: string;
  mp3: string | null;
}

async function fixture(): Promise<Fixture> {
  const root = await tmp.make('msr-sec-');
  const data = join(root, 'data');
  const out = join(root, 'out');
  await mkdir(data);
  await mkdir(out);
  const wav = await writeWav(join(data, 'talk.wav'), talk());
  if (!hasFfmpeg) return { data, media: null, out, wav, mp3: null };
  const media = join(root, 'media');
  await mkdir(media);
  const mp3 = join(media, 'talk.mp3');
  await transcode(wav, mp3);
  return { data, media, out, wav, mp3 };
}

interface Flow {
  name: string;
  args: (f: Fixture) => string[];
  /** What must be in the output folder afterwards. */
  produces: string[];
}

/** Every way to use the program that works on a WAV file, which needs no other program. */
const WAV_FLOWS: Flow[] = [
  { name: 'presets', args: () => ['presets', '--json'], produces: [] },
  { name: 'analyze', args: (f) => ['analyze', f.wav, '--json'], produces: [] },
  { name: 'analyze with voice detection', args: (f) => ['analyze', f.wav, '--mode', 'vad', '--json'], produces: [] },
  { name: 'remove, with a cut list', args: (f) => ['remove', f.wav, '-o', join(f.out, 'a.wav'), '--edl', join(f.out, 'a.edl.json')], produces: ['a.edl.json', 'a.wav'] },
  { name: 'remove with voice detection', args: (f) => ['remove', f.wav, '--mode', 'vad', '-o', join(f.out, 'b.wav')], produces: ['b.wav'] },
  { name: 'batch', args: (f) => ['batch', f.data, '--out-dir', join(f.out, 'batch'), '--json'], produces: ['batch'] },
];

/** The same, through the MCP server: one session that uses every tool and also fails on purpose. */
async function mcpTour(connection: Connected, f: Fixture): Promise<void> {
  const { tools } = await connection.client.listTools();
  expect(tools.map((tool) => tool.name).sort()).toEqual(['analyze_silence', 'batch_remove_silence', 'list_presets', 'remove_silence']);
  expect((await call(connection, 'list_presets', {})).presets).toBeDefined();
  await call(connection, 'analyze_silence', { inputPath: f.wav });
  await call(connection, 'analyze_silence', { inputPath: f.wav, mode: 'vad' });
  await call(connection, 'remove_silence', { inputPath: f.wav, outputPath: join(f.out, 'tour.wav'), edlPath: join(f.out, 'tour.edl.json') });
  await call(connection, 'batch_remove_silence', { inputDir: f.data, outputDir: join(f.out, 'tour-batch') });
  // A failure is an answer, not a crash.
  const missing = (await connection.client.callTool({ name: 'analyze_silence', arguments: { inputPath: join(f.data, 'nothere.wav') } })) as CallToolResult;
  expect(missing.isError).toBe(true);
  // Nothing but protocol came out of stdout (anything else is reported as an error by the client).
  expect(connection.errors).toEqual([]);
}

const TOUR_OUTPUT = ['tour-batch', 'tour.edl.json', 'tour.wav'];

/** The mp3 half of the tour, only when ffmpeg is installed. */
async function mcpFfmpegTour(connection: Connected, f: Fixture): Promise<void> {
  await call(connection, 'analyze_silence', { inputPath: f.mp3! });
  await call(connection, 'remove_silence', { inputPath: f.mp3!, outputPath: join(f.out, 'tour.mp3') });
}

/* ---------------------------------------------------------------------------------------------- */
/* The tripwire                                                                                    */
/* ---------------------------------------------------------------------------------------------- */

interface TrapEvent {
  kind: string;
  api?: string;
  target?: string;
  file?: string;
  args?: string[];
  envNames?: string[];
}

async function trapLog(): Promise<{ file: string; read: () => Promise<TrapEvent[]> }> {
  const file = join(await tmp.make('msr-trap-'), 'events.jsonl');
  return {
    file,
    read: async () =>
      (await readFile(file, 'utf8').catch(() => ''))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as TrapEvent),
  };
}

const isShell = (file: string): boolean => /(^|[\\/])(sh|bash|zsh|dash|ksh|csh|tcsh|fish|cmd|powershell|pwsh)(\.exe)?$/i.test(file);

/** A process that has the tripwire loaded; `code` is what runs in it. */
async function inTrap(code: string): Promise<TrapEvent[]> {
  const log = await trapLog();
  await exec(process.execPath, ['--import', TRAP, '-e', code], { env: { ...process.env, MEDIAWISP_TRAP_LOG: log.file } }).catch(() => undefined);
  return log.read();
}

/**
 * Everything the program started must be ffmpeg or ffprobe: found by absolute path, never through a shell, handed absolute file
 * names, allowed to read local files only, and never given a way to write a report file of its own.
 */
function expectOnlyCarefulFfmpeg(events: TrapEvent[]): TrapEvent[] {
  expect(events.filter((event) => event.kind !== 'trap-loaded' && event.kind !== 'spawn')).toEqual([]);
  const spawns = events.filter((event) => event.kind === 'spawn');
  for (const spawned of spawns) {
    const file = spawned.file!;
    expect(['ffmpeg', 'ffprobe'], `started ${file}`).toContain(basename(file).replace(/\.exe$/i, ''));
    expect(isShell(file), `${file} is a shell`).toBe(false);
    expect(isAbsolute(file), `${file} is not an absolute path`).toBe(true);
    const args = spawned.args!.slice(1);
    if (args.join(' ') !== '-hide_banner -version') {
      const whitelist = args.indexOf('-protocol_whitelist');
      expect(whitelist, `no -protocol_whitelist in ${args.join(' ')}`).toBeGreaterThanOrEqual(0);
      expect(args[whitelist + 1]).toBe('file');
      args.forEach((arg, index) => {
        if (arg === '-i') expect(isAbsolute(args[index + 1]!), `input ${args[index + 1]} is not absolute`).toBe(true);
      });
      expect(args.at(-1) === '-' || isAbsolute(args.at(-1)!), 'the output is an absolute path').toBe(true);
    }
    expect(spawned.envNames).not.toContain('FFREPORT');
    expect(spawned.envNames).toContain('AV_LOG_FORCE_NOCOLOR');
  }
  return spawns;
}

describe('the tripwire (so that "nothing happened" below means something)', () => {
  it.each([
    ['fetch', "fetch('http://127.0.0.1:9/')"],
    ['a TCP connection', "require('node:net').connect(9, '127.0.0.1')"],
    ['an HTTP request', "require('node:http').get('http://127.0.0.1:9/')"],
    ['an HTTPS request', "require('node:https').get('https://127.0.0.1:9/')"],
    ['a UDP socket', "require('node:dgram').createSocket('udp4')"],
    ['a DNS lookup', "require('node:dns').lookup('example.com', () => {})"],
    ['a listening server', "require('node:net').createServer().listen(0)"],
  ])('records and stops %s', async (_name, code) => {
    const events = await inTrap(code);
    expect(events[0]).toEqual({ kind: 'trap-loaded' });
    expect(events.filter((event) => event.kind === 'network')).toHaveLength(1);
  });

  it('records a shell as a shell, and a plain program as a plain program', async () => {
    const viaShell = await inTrap("require('node:child_process').exec('echo hi')");
    const plain = await inTrap("require('node:child_process').execFile(process.execPath, ['-v'], () => {})");
    expect(isShell(viaShell.find((event) => event.kind === 'spawn')!.file!)).toBe(true);
    expect(isShell(plain.find((event) => event.kind === 'spawn')!.file!)).toBe(false);
  });

  it('refuses the synchronous ways to start programs, and workers', async () => {
    for (const code of [
      "require('node:child_process').execSync('echo hi')",
      "require('node:child_process').spawnSync('echo', ['hi'])",
      "new (require('node:worker_threads').Worker)('1', { eval: true })",
    ]) {
      expect((await inTrap(code)).filter((event) => event.kind === 'process')).toHaveLength(1);
    }
  });
});

describe('under the tripwire, the real program', () => {
  it.each(WAV_FLOWS)('$name: touches no network and starts no process', async (flow) => {
    const f = await fixture();
    const log = await trapLog();
    const result = await run(flow.args(f), { nodeArgs: ['--import', TRAP], env: { MEDIAWISP_TRAP_LOG: log.file } });
    expect(result.code, result.stderr).toBe(0);
    expect(await log.read()).toEqual([{ kind: 'trap-loaded' }]);
    expect(await listAll(f.out)).toEqual(flow.produces);
  });

  it.skipIf(!hasFfmpeg)('starts only ffmpeg and ffprobe, carefully, when a file needs them', async () => {
    const f = await fixture();
    const log = await trapLog();
    const report = join(f.out, 'ffreport.log');
    const env = { MEDIAWISP_TRAP_LOG: log.file, FFREPORT: `file=${report}:level=32` };
    const launch = { nodeArgs: ['--import', TRAP], env };

    expect((await run(['analyze', f.mp3!, '--json'], launch)).code).toBe(0);
    expect((await run(['remove', f.mp3!, '-o', join(f.out, 'out.mp3')], launch)).code).toBe(0);
    expect((await run(['remove', f.mp3!, '--mode', 'vad', '-o', join(f.out, 'out.m4a')], launch)).code).toBe(0);
    expect((await run(['batch', f.media!, '--out-dir', join(f.out, 'batch'), '--json'], launch)).code).toBe(0);
    expect((await run(['doctor', '--json'], launch)).code).toBe(0);

    const spawns = expectOnlyCarefulFfmpeg(await log.read());
    expect(spawns.length).toBeGreaterThanOrEqual(10);
    // FFREPORT would have made ffmpeg write a log file; the program removes it from what ffmpeg is given.
    expect(await listAll(f.out)).not.toContain('ffreport.log');
  });

  it('serves a whole MCP session without network, shell or extra processes', async () => {
    const f = await fixture();
    const log = await trapLog();
    const connection = await connect({ nodeArgs: ['--import', TRAP], env: { MEDIAWISP_TRAP_LOG: log.file, FFREPORT: `file=${join(f.out, 'ffreport.log')}:level=32` } });
    await mcpTour(connection, f);
    if (hasFfmpeg) await mcpFfmpegTour(connection, f);
    await connection.client.close();
    const spawns = expectOnlyCarefulFfmpeg(await log.read());
    expect(spawns.length > 0).toBe(hasFfmpeg);
    expect(await listAll(f.out)).toEqual([...TOUR_OUTPUT, ...(hasFfmpeg ? ['tour.mp3'] : [])].sort());
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* An operating-system jail with no network                                                        */
/* ---------------------------------------------------------------------------------------------- */

/** A server on this machine that counts the requests it gets. Reaching it from inside a jail must be impossible. */
async function canary(): Promise<{ url: string; hits: () => number; close: () => Promise<void> }> {
  let hits = 0;
  const server = createServer((_request, response) => {
    hits += 1;
    response.end('hello');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/`, hits: () => hits, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

/** Exit code of `node -e` trying to fetch the url from inside the wrapper: 0 reached it, 7 could not. Anything else: the wrapper itself failed. */
async function reach(wrap: string[], url: string): Promise<number> {
  const script = 'fetch(process.argv[1]).then(() => process.exit(0), () => process.exit(7))';
  const [command, ...rest] = [...wrap, process.execPath, '-e', script, url];
  return exec(command!, rest).then(
    () => 0,
    (error: { code?: number }) => (typeof error.code === 'number' ? error.code : -1),
  );
}

/** A launcher that takes the network away from everything inside it, when this machine has one and it really works. */
async function findJail(): Promise<string[] | null> {
  const candidates: string[][] =
    process.platform === 'darwin'
      ? [['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)(deny network*)']]
      : process.platform === 'linux'
        ? [['unshare', '--map-root-user', '--net']]
        : [];
  const server = await canary();
  try {
    for (const wrap of candidates) {
      const outside = await reach([], server.url);
      const inside = await reach(wrap, server.url);
      if (outside === 0 && inside === 7 && server.hits() === 1) return wrap;
    }
    return null;
  } finally {
    await server.close();
  }
}

const jail = await findJail();

describe.skipIf(!jail)(`inside an operating-system jail with no network (${jail?.[0] ?? 'not available here'})`, () => {
  it('the jail really cuts the program off from a server running on the same machine', async () => {
    const server = await canary();
    try {
      expect(await reach([], server.url)).toBe(0);
      expect(await reach(jail!, server.url)).toBe(7);
      expect(server.hits()).toBe(1);
    } finally {
      await server.close();
    }
  });

  it.each(WAV_FLOWS)('$name: works', async (flow) => {
    const f = await fixture();
    const result = await run(flow.args(f), { wrap: jail! });
    expect(result.code, result.stderr).toBe(0);
    expect(await listAll(f.out)).toEqual(flow.produces);
  });

  it.skipIf(!hasFfmpeg)('files that need ffmpeg work too: it is cut off from the network as well', async () => {
    const f = await fixture();
    const launch = { wrap: jail! };
    expect((await run(['analyze', f.mp3!, '--json'], launch)).code).toBe(0);
    expect((await run(['remove', f.mp3!, '--mode', 'vad', '-o', join(f.out, 'out.mp3')], launch)).code).toBe(0);
    expect(await listAll(f.out)).toEqual(['out.mp3']);
  });

  it('a whole MCP session works', async () => {
    const f = await fixture();
    const connection = await connect({ wrap: jail! });
    await mcpTour(connection, f);
    if (hasFfmpeg) await mcpFfmpegTour(connection, f);
    expect(await listAll(f.out)).toEqual([...TOUR_OUTPUT, ...(hasFfmpeg ? ['tour.mp3'] : [])].sort());
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* The packed tarball, installed                                                                   */
/* ---------------------------------------------------------------------------------------------- */

interface Installed {
  dir: string;
  /** The package folder inside node_modules. */
  root: string;
  cli: string;
  bin: string;
  files: string[];
  size: number;
  unpackedSize: number;
}

let installation: Promise<Installed> | undefined;
const cleanups: string[] = [];
afterAll(async () => {
  await Promise.all(cleanups.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** `npm` through the node that is running the tests, so it works the same on every platform. */
async function npm(args: string[], cwd: string): Promise<string> {
  const script = process.env.npm_execpath;
  const viaNode = script !== undefined && /npm-cli\.c?js$/.test(script);
  const [command, ...rest] = viaNode ? [process.execPath, script, ...args] : [process.platform === 'win32' ? 'npm.cmd' : 'npm', ...args];
  const { stdout } = await exec(command!, rest, { cwd, shell: !viaNode && process.platform === 'win32' });
  return stdout;
}

/** Packs this project exactly as `npm publish` would, and installs the tarball into an empty folder, offline. */
function installPackage(): Promise<Installed> {
  installation ??= (async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'msr-pack-')));
    cleanups.push(dir);
    const packed = JSON.parse(await npm(['pack', '--ignore-scripts', '--json', '--pack-destination', dir], ROOT)) as {
      filename: string;
      size: number;
      unpackedSize: number;
      files: { path: string }[];
    }[];
    const [info] = packed;
    const prefix = join(dir, 'installed');
    await mkdir(prefix);
    await npm(['install', '--prefix', prefix, join(dir, info!.filename), '--ignore-scripts', '--no-audit', '--no-fund', '--offline'], dir);
    const root = join(prefix, 'node_modules', '@mediawisp', 'silence-remover-mcp');
    return {
      dir,
      root,
      cli: join(root, 'dist', 'cli.js'),
      bin: join(prefix, 'node_modules', '.bin', process.platform === 'win32' ? 'silence-remover-mcp.cmd' : 'silence-remover-mcp'),
      files: info!.files.map((file) => file.path).sort(),
      size: info!.size,
      unpackedSize: info!.unpackedSize,
    };
  })();
  return installation;
}

/* ---------------------------------------------------------------------------------------------- */
/* Node's permission model                                                                         */
/* ---------------------------------------------------------------------------------------------- */

async function findPermissionFlag(): Promise<string | null> {
  for (const flag of ['--permission', '--experimental-permission']) {
    if (
      await exec(process.execPath, [flag, '-e', '0']).then(
        () => true,
        () => false,
      )
    )
      return flag;
  }
  return null;
}

const permissionFlag = await findPermissionFlag();

describe.skipIf(!permissionFlag)("under Node's permission model, with access to the installed package and the two folders involved, and nothing else", () => {
  /** Read access to the package and the folders, write access to the output folder only. No child processes, no workers, no addons. */
  async function confined(f: Fixture): Promise<Launch> {
    const pack = await installPackage();
    return { cli: pack.cli, nodeArgs: [permissionFlag!, `--allow-fs-read=${pack.root}`, `--allow-fs-read=${f.data}`, `--allow-fs-read=${f.out}`, `--allow-fs-write=${f.out}`] };
  }

  it('the confinement is real: a read outside the granted folders is refused', async () => {
    const f = await fixture();
    const pack = await installPackage();
    const attempt = await exec(process.execPath, [permissionFlag!, `--allow-fs-read=${pack.root}`, '-e', `require('node:fs').readFileSync(${JSON.stringify(f.wav)})`]).then(
      () => 'allowed',
      (error: { stderr?: string }) => (/ERR_ACCESS_DENIED/.test(error.stderr ?? '') ? 'denied' : 'failed otherwise'),
    );
    expect(attempt).toBe('denied');
  });

  it.each(WAV_FLOWS)('$name: works', async (flow) => {
    const f = await fixture();
    const result = await run(flow.args(f), await confined(f));
    expect(result.code, result.stderr).toBe(0);
    expect(await listAll(f.out)).toEqual(flow.produces);
  });

  it('a file outside the folders it was given is refused with an explanation, not an "unexpected error"', async () => {
    const f = await fixture();
    const elsewhere = await fixture();
    const result = await run(['analyze', elsewhere.wav, '--quiet'], await confined(f));
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^Error \(input-unreadable\): Node's permission model does not allow reading "/);
    expect(result.stderr).toContain('--allow-fs-read=');
    expect(result.stderr).not.toContain('Unexpected error');
  });

  it('a whole MCP session works', async () => {
    const f = await fixture();
    const connection = await connect(await confined(f));
    await mcpTour(connection, f);
    expect(await listAll(f.out)).toEqual(TOUR_OUTPUT);
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* No code generation                                                                              */
/* ---------------------------------------------------------------------------------------------- */

describe('with `--disallow-code-generation-from-strings` (no eval, no `new Function`, anywhere, including the bundled libraries)', () => {
  const launch: Launch = { nodeArgs: ['--disallow-code-generation-from-strings'] };

  it('the switch really stops generated code', async () => {
    const result = await exec(process.execPath, ['--disallow-code-generation-from-strings', '-e', "new Function('return 1')"]).then(
      () => 'allowed',
      (error: { stderr?: string }) => (/EvalError|Code generation from strings disallowed/.test(error.stderr ?? '') ? 'refused' : 'failed otherwise'),
    );
    expect(result).toBe('refused');
  });

  it.each(WAV_FLOWS)('$name: works', async (flow) => {
    const f = await fixture();
    const result = await run(flow.args(f), launch);
    expect(result.code, result.stderr).toBe(0);
    expect(await listAll(f.out)).toEqual(flow.produces);
  });

  it('a whole MCP session works', async () => {
    const f = await fixture();
    const connection = await connect(launch);
    await mcpTour(connection, f);
    if (hasFfmpeg) await mcpFfmpegTour(connection, f);
    expect(connection.stderr()).toBe('');
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* What is shipped                                                                                 */
/* ---------------------------------------------------------------------------------------------- */

interface Metafile {
  inputs: Record<string, unknown>;
  outputs: Record<string, { imports: { path: string; kind: string; external?: boolean }[]; inputs: Record<string, unknown> }>;
}

/** Node built-ins the shipped code (including the bundled libraries) is allowed to import. No network module, no worker, no vm, no inspector. */
const ALLOWED_BUILTINS = ['child_process', 'crypto', 'fs', 'fs/promises', 'os', 'path', 'perf_hooks', 'process', 'stream', 'url', 'util'];

/** Everything third-party that goes into dist/ (the package has no runtime dependencies). A new entry is a deliberate decision: review it, then add it here. */
const BUNDLED_PACKAGES = ['@modelcontextprotocol/sdk', 'ajv', 'ajv-formats', 'fast-deep-equal', 'fast-uri', 'json-schema-traverse', 'zod', 'zod-to-json-schema'];

/**
 * How often each primitive appears in the shipped JavaScript, bundled libraries included. The single `new Function` is the schema
 * compiler of ajv (a dependency of the MCP SDK, used for JSON Schema validation that this server never asks for: its tools validate
 * with zod). "Never reached" is not taken on trust: the sessions above also run with code generation from strings switched off.
 * `child_process` is the ffmpeg bridge. Everything else must be absent.
 */
const SHIPPED_TOKENS: Record<string, number> = {
  'eval(': 0,
  'new Function': 1,
  'process.binding': 0,
  dlopen: 0,
  WebAssembly: 0,
  XMLHttpRequest: 0,
  WebSocket: 0,
  'fetch(': 0,
  child_process: 1,
};

const PACKAGE_FILES = [
  /^package\.json$/,
  /^LICENSE$/,
  /^README\.md$/,
  /^CHANGELOG\.md$/,
  /^THIRD-PARTY-NOTICES\.md$/,
  /^dist\/[\w.-]+\.js$/,
  /^dist\/index\.d\.ts$/,
  /^assets\/silero-vad-16k\.bin$/,
  /^assets\/SILERO-LICENSE\.txt$/,
  /^skills\/audio-silence-remover\/(SKILL|reference)\.md$/,
];

const packageName = (input: string): string | null => {
  const at = input.lastIndexOf('node_modules/');
  if (at < 0) return null;
  const parts = input.slice(at + 'node_modules/'.length).split('/');
  return parts[0]!.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]!;
};

describe('what is shipped', () => {
  it('contains only the files it should, and the ones that make it lawful and complete', async () => {
    const pack = await installPackage();
    expect(pack.files.filter((path) => !PACKAGE_FILES.some((allowed) => allowed.test(path)))).toEqual([]);
    for (const required of [
      'package.json',
      'LICENSE',
      'THIRD-PARTY-NOTICES.md',
      'dist/cli.js',
      'dist/index.js',
      'dist/index.d.ts',
      'assets/silero-vad-16k.bin',
      'assets/SILERO-LICENSE.txt',
      'skills/audio-silence-remover/SKILL.md',
    ]) {
      expect(pack.files, required).toContain(required);
    }
    expect(pack.size).toBeLessThan(3 * 1024 ** 2);
    expect(pack.unpackedSize).toBeLessThan(6 * 1024 ** 2);
  });

  it('installs as ONE package: nothing else is downloaded, and nothing runs at install time', async () => {
    const pack = await installPackage();
    const manifest = JSON.parse(await readFile(join(pack.root, 'package.json'), 'utf8')) as Record<string, unknown>;
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'bundleDependencies', 'bundledDependencies']) expect(manifest[field], field).toBeUndefined();
    expect((await readdir(join(pack.dir, 'installed', 'node_modules'))).filter((name) => !name.startsWith('.'))).toEqual(['@mediawisp']);
    const lock = JSON.parse(await readFile(join(pack.dir, 'installed', 'package-lock.json'), 'utf8')) as { packages: Record<string, { hasInstallScript?: boolean }> };
    expect(Object.keys(lock.packages).filter(Boolean)).toEqual(['node_modules/@mediawisp/silence-remover-mcp']);
    expect(Object.values(lock.packages).some((entry) => entry.hasInstallScript)).toBe(false);
  });

  it('only imports the Node built-ins it needs; process control is confined to the ffmpeg bridge, and third-party code only loads for the MCP server', async () => {
    const metafile = JSON.parse(await readFile(join(ROOT, 'dist', 'metafile-esm.json'), 'utf8')) as Metafile;
    const outputs = Object.entries(metafile.outputs);
    expect(outputs.length).toBeGreaterThan(0);

    const imported = new Set<string>();
    for (const [, output] of outputs) for (const entry of output.imports) if (entry.external) imported.add(entry.path.replace(/^node:/, ''));
    expect([...imported].filter((name) => !ALLOWED_BUILTINS.includes(name))).toEqual([]);

    for (const [file, output] of outputs) {
      const importsChildProcess = output.imports.some((entry) => entry.external && /^(node:)?child_process$/.test(entry.path));
      const hasBridge = Object.keys(output.inputs).includes('src/engine/ffmpeg.ts');
      expect(importsChildProcess, `${file} imports child_process`).toBe(hasBridge);
      const vendored = Object.keys(output.inputs).filter((input) => input.includes('node_modules/'));
      expect(vendored.length > 0, `${file} contains third-party code`).toBe(/^dist\/server-[\w-]+\.js$/.test(file));
    }
    // The library entry and every CLI command except `mcp` run without any third-party code; the server chunk is a dynamic import.
    const cli = metafile.outputs['dist/cli.js']!;
    expect(cli.imports.filter((entry) => /server-/.test(entry.path)).map((entry) => entry.kind)).toEqual(['dynamic-import']);
    expect(metafile.outputs['dist/index.js']!.imports.some((entry) => /server-/.test(entry.path))).toBe(false);
  });

  it('the shipped text itself (not just the build record) imports only allowed built-ins and holds no native-code, network or dynamic-code primitive', async () => {
    const pack = await installPackage();
    const specifiers = new Set<string>();
    const mentions = new Map<string, number>();
    for (const name of (await readdir(join(pack.root, 'dist'))).filter((file) => file.endsWith('.js'))) {
      const text = await readFile(join(pack.root, 'dist', name), 'utf8');
      for (const match of text.matchAll(/^(?:import|export)\b[^\n]*?\bfrom\s*"([^"\n]+)";?$/gm)) specifiers.add(match[1]!);
      for (const match of text.matchAll(/^import\s*"([^"\n]+)";?$/gm)) specifiers.add(match[1]!);
      for (const match of text.matchAll(/\bimport\(\s*"([^"\n]+)"\s*\)/g)) specifiers.add(match[1]!);
      for (const token of Object.keys(SHIPPED_TOKENS)) mentions.set(token, (mentions.get(token) ?? 0) + text.split(token).length - 1);
    }
    expect([...specifiers].filter((specifier) => !specifier.startsWith('./') && !ALLOWED_BUILTINS.includes(specifier.replace(/^node:/, '')))).toEqual([]);
    expect(Object.fromEntries(mentions)).toEqual(SHIPPED_TOKENS);
  });

  it('bundles exactly the reviewed third-party packages, and none of the SDK that serves or calls over a network', async () => {
    const metafile = JSON.parse(await readFile(join(ROOT, 'dist', 'metafile-esm.json'), 'utf8')) as Metafile;
    const inputs = Object.keys(metafile.inputs);
    expect([...new Set(inputs.map(packageName).filter((name): name is string => name !== null))].sort()).toEqual(BUNDLED_PACKAGES);
    const sdk = inputs.filter((input) => input.includes('node_modules/@modelcontextprotocol/sdk/'));
    expect(sdk.length).toBeGreaterThan(5);
    expect(sdk.filter((input) => /\/(client|auth|sse|streamableHttp|websocket|express|middleware|cli)\b/i.test(input) || /(Http|sse|websocket)/i.test(basename(input)))).toEqual(
      [],
    );
  });

  it('contains no path of the machine it was built on, and no source maps', async () => {
    const pack = await installPackage();
    for (const name of (await readdir(join(pack.root, 'dist'))).filter((file) => file.endsWith('.js'))) {
      const text = await readFile(join(pack.root, 'dist', name), 'utf8');
      expect(text, name).not.toContain(ROOT.replace(/[\\/]$/, ''));
      expect(text, name).not.toMatch(/sourceMappingURL/);
    }
  });

  it('has up-to-date third-party notices (the bundled licenses, generated from the build)', async () => {
    await expect(exec(process.execPath, ['scripts/notices.mjs', '--check'], { cwd: ROOT })).resolves.toBeDefined();
  });

  it.skipIf(process.platform === 'win32')('the installed command works: version, presets, and an MCP handshake from the installed copy', async () => {
    const pack = await installPackage();
    expect(existsSync(pack.bin)).toBe(true);
    const version = await exec(pack.bin, ['--version']);
    expect(version.stdout).toBe(`silence-remover-mcp ${VERSION}\n`);
    const presets = await exec(join(pack.dir, 'installed', 'node_modules', '.bin', 'mediawisp-silence'), ['presets', '--json']);
    expect(JSON.parse(presets.stdout)).toEqual(describePresets());

    const f = await fixture();
    const connection = await connect({ cli: pack.cli });
    expect(connection.client.getServerVersion()).toMatchObject({ version: VERSION });
    await mcpTour(connection, f);
    expect(connection.stderr()).toBe('');
    // The installed copy is the same code as this build: the same analysis (only the stopwatch differs).
    const analysis = async (launch: Launch): Promise<unknown> => {
      const result = await run(['analyze', f.wav, '--json'], launch);
      expect(result.code, result.stderr).toBe(0);
      const { timings: _timings, ...rest } = JSON.parse(result.stdout) as Record<string, unknown>;
      return rest;
    };
    expect(await analysis({ cli: pack.cli })).toEqual(await analysis({}));
  });
});
