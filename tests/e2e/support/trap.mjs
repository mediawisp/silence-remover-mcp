/**
 * A tripwire for the security tests. Preload it into a Node process (`node --import trap.mjs program.js`) and it
 *
 *   - records, and then refuses, every attempt to reach the network: sockets, HTTP(S), HTTP/2, UDP, DNS, `fetch`, WebSocket;
 *   - records every program that gets started (one record per process, with its argument list and the NAMES of the environment
 *     variables it was given), and refuses the synchronous variants and anything that spawns code inside this process
 *     (worker threads, `vm`, the inspector);
 *   - refuses to list the machine's network interfaces.
 *
 * The record goes to the file named by MEDIAWISP_TRAP_LOG, one JSON object per line. The first line is always
 * `{"kind":"trap-loaded"}`, so a test can tell a trap that never ran from a program that behaved.
 *
 * Why patch the JavaScript layer instead of using the operating system? Both are used: the OS-level run (sandbox-exec, unshare)
 * proves that nothing can get out; this trap shows exactly what the program TRIED to do, which is what a reviewer wants to read.
 */
import { appendFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';

const require = createRequire(import.meta.url);
const logFile = process.env.MEDIAWISP_TRAP_LOG;
if (!logFile) throw new Error('MEDIAWISP_TRAP_LOG must name the file the trap writes its record to.');

const record = (kind, detail = {}) => appendFileSync(logFile, `${JSON.stringify({ kind, ...detail })}\n`);
const refusal = (api) => new Error(`trap: ${api} is not allowed here`);
const describe = (value) =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value)
    : value && typeof value === 'object'
      ? [value.host ?? value.hostname ?? value.path ?? '', value.port ?? ''].join(':')
      : '';

/** Replaces `owner[name]` with a function that records the attempt and throws. */
function forbid(owner, name, kind, api = name) {
  if (!owner || typeof owner[name] !== 'function') return;
  owner[name] = function refused(...args) {
    record(kind, { api, target: describe(args[0]) });
    throw refusal(api);
  };
}

record('trap-loaded');

// --- network ---------------------------------------------------------------------------------------------------------------
const net = require('node:net');
forbid(net.Socket.prototype, 'connect', 'network', 'net.Socket#connect');
forbid(net.Server.prototype, 'listen', 'network', 'net.Server#listen');
for (const name of ['connect', 'createConnection', 'createServer']) forbid(net, name, 'network', `net.${name}`);

const tls = require('node:tls');
for (const name of ['connect', 'createServer']) forbid(tls, name, 'network', `tls.${name}`);

for (const moduleName of ['node:http', 'node:https']) {
  const module = require(moduleName);
  for (const name of ['request', 'get', 'createServer']) forbid(module, name, 'network', `${moduleName.slice(5)}.${name}`);
}
const http2 = require('node:http2');
for (const name of ['connect', 'createServer', 'createSecureServer']) forbid(http2, name, 'network', `http2.${name}`);

const dgram = require('node:dgram');
forbid(dgram, 'createSocket', 'network', 'dgram.createSocket');

const dns = require('node:dns');
for (const name of Object.keys(dns).filter((key) => /^(lookup|lookupService|resolve\w*|reverse)$/.test(key))) forbid(dns, name, 'network', `dns.${name}`);
for (const name of Object.keys(dns.promises).filter((key) => /^(lookup|lookupService|resolve\w*|reverse)$/.test(key)))
  forbid(dns.promises, name, 'network', `dns.promises.${name}`);

for (const name of ['fetch', 'WebSocket', 'EventSource']) {
  if (typeof globalThis[name] === 'undefined') continue;
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: function refused(target) {
      record('network', { api: name, target: describe(target?.url ?? target) });
      throw refusal(name);
    },
  });
}
forbid(require('node:os'), 'networkInterfaces', 'network', 'os.networkInterfaces');

// --- other programs and other code -------------------------------------------------------------------------------------------
const childProcess = require('node:child_process');
const originalSpawn = childProcess.ChildProcess.prototype.spawn;
childProcess.ChildProcess.prototype.spawn = function spawn(options) {
  // Every asynchronous variant (spawn, exec, execFile, fork) ends up here, with the shell already folded into file and args.
  record('spawn', {
    file: options.file,
    args: options.args,
    envNames: (options.envPairs ?? []).map((pair) => pair.slice(0, pair.indexOf('='))),
  });
  return originalSpawn.call(this, options);
};
for (const name of ['spawnSync', 'execSync', 'execFileSync']) forbid(childProcess, name, 'process', `child_process.${name}`);

forbid(require('node:cluster'), 'fork', 'process', 'cluster.fork');
const workerThreads = require('node:worker_threads');
workerThreads.Worker = class Worker {
  constructor() {
    record('process', { api: 'worker_threads.Worker' });
    throw refusal('worker_threads.Worker');
  }
};
const vm = require('node:vm');
for (const name of ['runInContext', 'runInNewContext', 'runInThisContext', 'compileFunction']) forbid(vm, name, 'code', `vm.${name}`);
vm.Script = class Script {
  constructor() {
    record('code', { api: 'vm.Script' });
    throw refusal('vm.Script');
  }
};
try {
  forbid(require('node:inspector'), 'open', 'code', 'inspector.open');
} catch {
  // a Node built without the inspector has nothing to forbid
}

syncBuiltinESMExports();
