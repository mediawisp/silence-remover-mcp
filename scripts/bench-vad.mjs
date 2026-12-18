#!/usr/bin/env node
/**
 * How fast does the voice-detection network run on this machine? Runs the same TypeScript the worker runs (Node
 * strips the type annotations itself) over a synthetic 16 kHz signal and prints the speed as a multiple of real time.
 *
 * Usage: node scripts/bench-vad.mjs [seconds=120] [repeats=3]
 *
 * The README speed claims are the median of several runs of exactly this script (see docs/performance.md).
 */
import { performance } from 'node:perf_hooks';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSileroWeights, runSilero, SILERO_WINDOW } from '../src/core/vad/silero.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const weights = parseSileroWeights(readFileSync(join(root, 'assets', 'silero-vad-16k.bin')));
const seconds = Number(process.argv[2] ?? 120);
const repeats = Math.max(1, Number(process.argv[3] ?? 3));

const signal = new Float32Array(16000 * seconds);
let seed = 12345;
let phase = 0;
for (let i = 0; i < signal.length; i += 1) {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  const t = i / 16000;
  phase += (2 * Math.PI * (150 + 40 * Math.sin(2 * Math.PI * 0.7 * t))) / 16000;
  let voiced = 0;
  for (let h = 1; h <= 12; h += 1) voiced += Math.sin(h * phase) / h ** 1.2;
  const cycle = t % 0.7;
  signal[i] = 0.35 * (cycle >= 0.45 ? 0 : Math.sin((Math.PI * cycle) / 0.45) ** 0.5) * voiced + 0.004 * ((seed / 4294967296 - 0.5) * 2);
}

await runSilero(signal.subarray(0, 16000 * 5), weights); // warm up the JIT
const speeds = [];
let windows = 0;
for (let run = 0; run < repeats; run += 1) {
  const start = performance.now();
  const probabilities = await runSilero(signal, weights);
  const ms = performance.now() - start;
  windows = probabilities.length;
  speeds.push((seconds * 1000) / ms);
}
speeds.sort((a, b) => a - b);
const speed = speeds[Math.floor(speeds.length / 2)];
console.log(`${windows} windows of ${SILERO_WINDOW} samples, ${repeats} run(s): ${speeds.map((s) => s.toFixed(1)).join(', ')}x real time`);
console.log(
  `${seconds} s of audio, median ${speed.toFixed(1)}x real time, one hour in ${(3600 / speed).toFixed(0)} s (node ${process.version}, ${process.platform}/${process.arch})`,
);
