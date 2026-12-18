#!/usr/bin/env node
import { cleanupTempSync } from './engine';
import { runCli } from './cli/run';

/**
 * The executable: `silence-remover-mcp` and `mediawisp-silence` both start here. Everything it does is in `cli/run.ts`; this file
 * only connects it to the process (streams, signals, exit code).
 */
const controller = new AbortController();
let signalsReceived = 0;
for (const name of ['SIGINT', 'SIGTERM'] as const) {
  process.on(name, () => {
    signalsReceived += 1;
    // First time: stop the work and let it clean up. Second time: the person is in a hurry.
    if (signalsReceived > 1) process.exit(130);
    controller.abort();
  });
}

// `silence-remover-mcp analyze x.wav | head` closes the pipe early: that is not an error.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

for (const event of ['uncaughtException', 'unhandledRejection'] as const) {
  process.on(event, (error) => {
    cleanupTempSync();
    console.error(`silence-remover-mcp: ${event}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    process.exit(1);
  });
}

const code = await runCli(process.argv.slice(2), {
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  env: process.env,
  signal: controller.signal,
});

// Let buffered output drain and the process end by itself; if something still holds it open (a stray handle), leave anyway.
process.exitCode = code;
setTimeout(() => process.exit(code), 3000).unref();
