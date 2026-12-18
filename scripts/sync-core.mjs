#!/usr/bin/env node
/**
 * Keeps the audio core in step with the MediaWisp web app (https://mediawisp.com/), which is the single source of truth for
 * the audio algorithms and the pure-TypeScript Silero VAD port. The files are copied, not forked: the web app and this package
 * run the same code, byte for byte, and `src/core/UPSTREAM.json` records the commit they came from and a SHA-256 per file.
 *
 *   node scripts/sync-core.mjs <path to a clean checkout of the web app>   copy the files and rewrite src/core/UPSTREAM.json
 *   node scripts/sync-core.mjs --verify                                    check that nothing was edited by hand (also run by the tests)
 *
 * Only the web app's maintainers need the first form. Everyone else only ever sees `--verify` pass.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = join(root, 'src', 'core', 'UPSTREAM.json');

/** editor-only modules of the web app (waveform drawing, undo/redo) that this package does not ship */
const OMITTED_MODULES = ['history', 'peaks'];

const dropOmittedExports = (text) =>
  text
    .split('\n')
    .filter((line) => !OMITTED_MODULES.some((name) => line.includes(`'./${name}'`)))
    .join('\n');

const AUDIO = ['analysis', 'config', 'edl-export', 'edl', 'pcm', 'pipeline', 'plan', 'ranges', 'render', 'resample', 'timemap', 'types', 'wav'];
const VAD = ['index', 'run', 'silero', 'speech'];

/** [path here, path in the web app, optional transform applied while copying] */
const FILES = [
  ...AUDIO.map((name) => [`src/core/audio/${name}.ts`, `src/core/audio/${name}.ts`]),
  ['src/core/audio/index.ts', 'src/core/audio/index.ts', dropOmittedExports],
  ...VAD.map((name) => [`src/core/vad/${name}.ts`, `src/core/vad/${name}.ts`]),
  ['assets/silero-vad-16k.bin', 'src/assets/models/silero-vad-16k.bin'],
  ['tests/fixtures/vad/silero-reference.json', 'tests/fixtures/vad/silero-reference.json'],
  ['tests/helpers/signals.ts', 'tests/helpers/signals.ts'],
];

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

function verify() {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const problems = [];
  for (const [here] of FILES) {
    const expected = manifest.files[here];
    const path = join(root, here);
    if (!expected) problems.push(`${here}: not listed in UPSTREAM.json`);
    else if (!existsSync(path)) problems.push(`${here}: missing`);
    else if (sha256(path) !== expected) problems.push(`${here}: differs from the recorded upstream copy`);
  }
  return problems;
}

function sync(upstream) {
  const git = (...args) => execFileSync('git', ['-C', upstream, ...args], { encoding: 'utf8' }).trim();
  const dirty = git('status', '--porcelain', '--', 'src/core', 'src/assets/models', 'tests/fixtures/vad', 'tests/helpers/signals.ts');
  if (dirty) {
    console.error(`The web app has uncommitted changes in the files to copy, so no commit describes them:\n${dirty}`);
    process.exit(1);
  }
  const files = {};
  for (const [here, there, transform] of FILES) {
    const from = join(upstream, there);
    const to = join(root, here);
    mkdirSync(dirname(to), { recursive: true });
    if (transform) writeFileSync(to, transform(readFileSync(from, 'utf8')));
    else copyFileSync(from, to);
    files[here] = sha256(to);
  }
  const manifest = {
    source: 'MediaWisp web app (https://mediawisp.com/): src/core/audio, src/core/vad and the Silero VAD v6 weights',
    commit: git('rev-parse', 'HEAD'),
    syncedOn: new Date().toLocaleDateString('sv-SE'), // local date, YYYY-MM-DD
    omitted: OMITTED_MODULES.map((name) => `src/core/audio/${name}.ts (editor only)`),
    transformed: { 'src/core/audio/index.ts': `drops the exports of ${OMITTED_MODULES.map((name) => `./${name}`).join(' and ')}; everything else is verbatim` },
    files,
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Copied ${FILES.length} files from ${upstream} at ${manifest.commit}`);
}

const arg = process.argv[2];
if (arg === '--verify') {
  const problems = verify();
  if (problems.length > 0) {
    console.error(`src/core no longer matches the web app:\n  ${problems.join('\n  ')}\nChange the web app and run \`npm run sync-core -- <path>\` instead of editing the copy.`);
    process.exit(1);
  }
  console.log(`${FILES.length} files match the recorded upstream copy.`);
} else if (arg) {
  sync(resolve(arg));
  const problems = verify();
  if (problems.length > 0) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
} else {
  console.error('Usage: node scripts/sync-core.mjs <path to the web app checkout> | --verify');
  process.exit(2);
}
