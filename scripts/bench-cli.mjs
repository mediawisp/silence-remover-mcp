#!/usr/bin/env node
/**
 * How long does the built program take on a long recording, as a user experiences it (process start, reading, detection, writing)?
 *
 *   node scripts/bench-cli.mjs                       60-minute recordings, the median of 3 runs of each command, Markdown on stdout
 *   node scripts/bench-cli.mjs --minutes 30 --runs 1
 *   node scripts/bench-cli.mjs --write               also rewrite the table in docs/performance.md
 *   node scripts/bench-cli.mjs --say                 build the recordings from speech made by macOS `say` (needs ffmpeg): what docs/performance.md uses
 *   node scripts/bench-cli.mjs --speech clip.wav     the same from any short recording of speech with a few pauses (needs ffmpeg)
 *   node scripts/bench-cli.mjs --wav episode.wav     time one existing file instead of making recordings
 *
 * Needs a build (`npm run build`). A short clip is repeated for the whole length. Every stage costs the same whatever the audio is
 * (the threshold scan looks at every sample, the voice model at every 32 ms window), so repeating a clip is fine for a speed test, and
 * nothing recorded has to live in the repository. Without --say or --speech the clip is synthetic: voiced "syllables" with pauses.
 * Voice detection does not take that for speech, so its "Removed" column is meaningless then; the speeds are still right.
 * Speeds are audio duration divided by wall-clock time, so "100x" means an hour of audio in 36 seconds.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { cpus, loadavg, platform, arch, tmpdir, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(root, 'dist', 'cli.js');

const flag = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? fallback : (process.argv[at + 1] ?? fallback);
};
const minutes = Number(flag('minutes', 60));
const runs = Math.max(1, Number(flag('runs', 3)));
const writeDoc = process.argv.includes('--write');
const existing = flag('wav', null);

/** A 20-second synthetic phrase (voiced syllables, then a pause of 1.4 s) as 16-bit PCM. */
function syntheticClip(rate, channels) {
  const seconds = 20;
  const frames = rate * seconds;
  const samples = new Int16Array(frames * channels);
  let seed = 12345;
  for (let c = 0; c < channels; c += 1) {
    let phase = c * 0.7;
    for (let i = 0; i < frames; i += 1) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const t = i / rate;
      phase += (2 * Math.PI * (150 + 40 * Math.sin(2 * Math.PI * 0.7 * t) + 6 * c)) / rate;
      let voiced = 0;
      for (let h = 1; h <= 8; h += 1) voiced += Math.sin(h * phase) / h ** 1.2;
      const cycle = t % 0.7;
      const envelope = t < seconds - 1.4 ? (cycle >= 0.45 ? 0 : Math.sin((Math.PI * cycle) / 0.45) ** 0.5) : 0;
      samples[i * channels + c] = Math.round(32767 * (0.35 * envelope * voiced + 0.003 * ((seed / 4294967296 - 0.5) * 2)));
    }
  }
  return { rate, channels, bytes: Buffer.from(samples.buffer) };
}

/** The sample rate, channel count and raw samples of a 16-bit PCM WAV file. */
async function readClip(path) {
  const buffer = await readFile(path);
  let at = 12;
  let format = null;
  while (at + 8 <= buffer.length) {
    const id = buffer.toString('ascii', at, at + 4);
    const size = buffer.readUInt32LE(at + 4);
    if (id === 'fmt ') format = { channels: buffer.readUInt16LE(at + 10), rate: buffer.readUInt32LE(at + 12), bits: buffer.readUInt16LE(at + 22) };
    if (id === 'data' && format) {
      if (format.bits !== 16) throw new Error(`${path}: only 16-bit PCM clips are supported (convert it with ffmpeg -c:a pcm_s16le).`);
      return { rate: format.rate, channels: format.channels, bytes: buffer.subarray(at + 8, at + 8 + Math.min(size, buffer.length - at - 8)) };
    }
    at += 8 + size + (size % 2);
  }
  throw new Error(`${path} is not a WAV file this script can read.`);
}

/** A 16-bit PCM WAV file of the given length made by repeating the clip (an hour of stereo 44.1 kHz is 635 MB). */
async function writeTiled(path, clip, totalSeconds) {
  const frameBytes = clip.channels * 2;
  const frames = Math.round(totalSeconds * clip.rate);
  const dataBytes = frames * frameBytes;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(clip.channels, 22);
  header.writeUInt32LE(clip.rate, 24);
  header.writeUInt32LE(clip.rate * frameBytes, 28);
  header.writeUInt16LE(frameBytes, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataBytes, 40);

  const handle = await open(path, 'w');
  try {
    await handle.write(header);
    const tile = clip.bytes.subarray(0, clip.bytes.length - (clip.bytes.length % frameBytes));
    let written = 0;
    while (written < dataBytes) {
      const piece = tile.subarray(0, Math.min(tile.length, dataBytes - written));
      await handle.write(piece);
      written += piece.length;
    }
  } finally {
    await handle.close();
  }
}

/** The clip all recordings are made from, converted to the requested layout, or a synthetic one. */
async function clipFor(source, rate, channels, scratch) {
  if (!source) return syntheticClip(rate, channels);
  const converted = join(scratch, `clip-${rate}-${channels}.wav`);
  await exec('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-i', source, '-ac', String(channels), '-ar', String(rate), '-c:a', 'pcm_s16le', converted]);
  return readClip(converted);
}

/** 15 seconds of speech with three pauses, spoken by the operating system's synthesiser: no recording of a person is involved. */
async function sayClip(scratch) {
  if (platform() !== 'darwin') throw new Error('--say needs macOS. Pass --speech <wav> with a short recording of speech instead.');
  const aiff = join(scratch, 'say.aiff');
  const text =
    'Welcome to the show. [[slnc 1600]] Today we are going to talk about removing silence from audio recordings. [[slnc 2200]] It is quick, private, and everything stays on your device. [[slnc 1800]] Thanks for listening.';
  await exec('say', ['-v', 'Samantha', '-o', aiff, text]);
  return aiff;
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** Starts `node dist/cli.js <args>` and returns the wall-clock seconds and the JSON it printed. */
async function timed(args) {
  const started = performance.now();
  const { stdout } = await exec(process.execPath, [cli, ...args, '--json', '--quiet'], { maxBuffer: 64 * 1024 * 1024 });
  return { seconds: (performance.now() - started) / 1000, json: JSON.parse(stdout) };
}

async function measure(label, file, audioSeconds, scratch) {
  const rows = [];
  for (const [command, mode] of [
    ['analyze', 'threshold'],
    ['analyze', 'vad'],
    ['remove', 'threshold'],
    ['remove', 'vad'],
  ]) {
    const seconds = [];
    let removed = null;
    for (let run = 0; run < runs; run += 1) {
      const output = command === 'remove' ? ['-o', join(scratch, `out-${run}${file.endsWith('.mp3') ? '.mp3' : '.wav'}`)] : [];
      const result = await timed([command, file, '--mode', mode, ...output]);
      seconds.push(result.seconds);
      removed = result.json.result?.removedPercent ?? null;
      if (output.length > 0) await rm(output[1], { force: true });
    }
    const wall = median(seconds);
    rows.push({ label, command: `${command}${mode === 'vad' ? ' --mode vad' : ''}`, wall, speed: audioSeconds / wall, removed });
    process.stderr.write(`${label}: ${command} ${mode}: ${wall.toFixed(1)} s (${(audioSeconds / wall).toFixed(0)}x)\n`);
  }
  return rows;
}

const fmtSeconds = (s) => (s < 10 ? `${s.toFixed(2)} s` : s < 100 ? `${s.toFixed(1)} s` : `${Math.round(s)} s`);
const table = (rows) =>
  [
    '| Recording | Command | Wall time | Speed | Removed |',
    '|---|---|---:|---:|---:|',
    ...rows.map(
      (row) =>
        `| ${row.label} | \`${row.command}\` | ${fmtSeconds(row.wall)} | ${Math.round(row.speed)}x real time | ${row.removed === null ? 'n/a' : `${row.removed.toFixed(0)} %`} |`,
    ),
  ].join('\n');

async function ffmpegVersion() {
  try {
    const { stdout } = await exec('ffmpeg', ['-hide_banner', '-version']);
    return /version\s+(\S+)/.exec(stdout)?.[1] ?? null;
  } catch {
    return null;
  }
}

const loadAtStart = loadavg()[0];
const scratch = await mkdtemp(join(tmpdir(), 'msr-bench-'));
try {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const ffmpeg = await ffmpegVersion();
  const sections = [];
  if (existing) {
    const probe = await timed(['analyze', existing]);
    const label = `${existing} (${probe.json.input.durationSeconds.toFixed(0)} s)`;
    sections.push(['Your file', table(await measure(label, existing, probe.json.input.durationSeconds, scratch))]);
  } else {
    const seconds = minutes * 60;
    const source = flag('speech', null) ?? (process.argv.includes('--say') ? await sayClip(scratch) : null);
    const files = [
      ['mono, 16 kHz', 16000, 1],
      ['stereo, 44.1 kHz', 44100, 2],
    ];
    const wavRows = [];
    let stereo = null;
    for (const [name, rate, channels] of files) {
      const path = join(scratch, `${rate}-${channels}.wav`);
      process.stderr.write(`making ${minutes} min ${name} WAV...\n`);
      await writeTiled(path, await clipFor(source, rate, channels, scratch), seconds);
      process.stderr.write(`  ${((await stat(path)).size / 1024 ** 2).toFixed(0)} MB\n`);
      wavRows.push(...(await measure(`${minutes} min ${name} WAV`, path, seconds, scratch)));
      if (channels === 2) stereo = path;
      else await rm(path, { force: true });
    }
    sections.push(['WAV files (read directly, no other program involved)', table(wavRows)]);
    if (ffmpeg && stereo) {
      const half = (minutes / 2) * 60;
      const wav = join(scratch, 'half.wav');
      await writeTiled(wav, await clipFor(source, 44100, 2, scratch), half);
      const mp3 = join(scratch, 'half.mp3');
      await exec('ffmpeg', ['-nostdin', '-v', 'error', '-i', wav, '-b:a', '192k', mp3]);
      await rm(wav, { force: true });
      await rm(stereo, { force: true });
      sections.push([
        `MP3 through ffmpeg ${ffmpeg} (decoded to a temporary file first; "remove" also encodes an MP3 at 192 kbit/s)`,
        table(await measure(`${minutes / 2} min stereo 44.1 kHz MP3`, mp3, half, scratch)),
      ]);
    }
  }

  const machine = `${cpus()[0].model.trim()}, ${cpus().length} cores, ${Math.round(totalmem() / 1024 ** 3)} GB RAM, ${platform()}/${arch()}, Node ${process.version}`;
  const loadAtEnd = loadavg()[0];
  const load = `The one-minute load average was ${loadAtStart.toFixed(1)} at the start and ${loadAtEnd.toFixed(1)} at the end`;
  const body = [
    `Measured ${new Date().toLocaleDateString('en-CA')} with ${pkg.name} ${pkg.version} on ${machine}.`,
    `Each figure is the median of ${runs} run${runs === 1 ? '' : 's'}, one command per process, wall-clock time from start to exit. ` +
      (Math.max(loadAtStart, loadAtEnd) > 1.5 ? `${load}: other programs were running, so an idle machine may be a little faster.` : `${load}: the machine was otherwise idle.`),
    '',
    ...sections.flatMap(([title, markdown]) => [`### ${title}`, '', markdown, '']),
  ].join('\n');
  console.log(body);

  if (writeDoc) {
    const path = join(root, 'docs', 'performance.md');
    const doc = await readFile(path, 'utf8');
    const start = '<!-- bench:start -->';
    const end = '<!-- bench:end -->';
    if (!doc.includes(start) || !doc.includes(end)) throw new Error(`${path} has no ${start} ... ${end} markers.`);
    await writeFile(path, `${doc.slice(0, doc.indexOf(start) + start.length)}\n\n${body}\n${doc.slice(doc.indexOf(end))}`);
    process.stderr.write(`Updated ${path}\n`);
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
