#!/usr/bin/env node
/**
 * Writes THIRD-PARTY-NOTICES.md: the licenses of everything that is inside the published package that this project did not
 * write. The package has no runtime dependencies because the MCP SDK and the libraries it needs are bundled into `dist/`;
 * the list of what was bundled comes from the build itself (`dist/metafile-esm.json`), so it cannot drift from the code.
 *
 *   node scripts/notices.mjs           rewrite THIRD-PARTY-NOTICES.md (run `npm run build` first)
 *   node scripts/notices.mjs --check   exit 1 if the committed file is out of date (also part of `npm run test:e2e`)
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outPath = join(root, 'THIRD-PARTY-NOTICES.md');
const metafilePath = join(root, 'dist', 'metafile-esm.json');

/** The packages the build bundled, by name, from the files esbuild says went into the bundle. */
export function bundledPackages() {
  if (!existsSync(metafilePath)) throw new Error('dist/metafile-esm.json is missing: run "npm run build" first.');
  const metafile = JSON.parse(readFileSync(metafilePath, 'utf8'));
  const dirs = new Map();
  for (const input of Object.keys(metafile.inputs)) {
    const at = input.lastIndexOf('node_modules/');
    if (at < 0) continue;
    const parts = input.slice(at + 'node_modules/'.length).split('/');
    const name = parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
    dirs.set(name, join(root, input.slice(0, at), 'node_modules', name));
  }
  return [...dirs.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, dir]) => {
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      const licenseFile = readdirSync(dir).find((file) => /^(licen[cs]e|copying)(\.|$)/i.test(file));
      if (!licenseFile) throw new Error(`${name} has no license file; check its terms before it is bundled.`);
      const license = typeof manifest.license === 'string' ? manifest.license : null;
      if (!license) throw new Error(`${name} does not declare a license in its package.json.`);
      return { name, version: manifest.version, license, text: readFileSync(join(dir, licenseFile), 'utf8').trim(), homepage: manifest.homepage ?? manifest.repository?.url ?? '' };
    });
}

export function render() {
  const packages = bundledPackages();
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const sileroLicense = readFileSync(join(root, 'assets', 'SILERO-LICENSE.txt'), 'utf8').trim();
  const sileroHash = createHash('sha256')
    .update(readFileSync(join(root, 'assets', 'silero-vad-16k.bin')))
    .digest('hex');

  const lines = [
    '# Third-party notices',
    '',
    `${pkg.name} is released under the MIT license (see LICENSE). It contains the third-party material below.`,
    '',
    'The package has no runtime dependencies: the MCP SDK and the libraries it needs are bundled into `dist/` when the package is built,',
    'so installing it downloads nothing else. This file is generated from the build (`npm run notices`); do not edit it by hand.',
    '',
    '## Voice model',
    '',
    '`assets/silero-vad-16k.bin` holds the weights of **Silero VAD** (v6, 16 kHz), converted from the official model to a plain binary file;',
    'the network is re-implemented in TypeScript (`src/core/vad/silero.ts`) and checked against the probabilities onnxruntime produces.',
    'Source: https://github.com/snakers4/silero-vad',
    '',
    `SHA-256 of \`silero-vad-16k.bin\`: \`${sileroHash}\``,
    '',
    '```text',
    sileroLicense,
    '```',
    '',
    '## Libraries bundled into dist/',
    '',
    '| Package | Version | License |',
    '|---|---|---|',
    ...packages.map((entry) => `| ${entry.name} | ${entry.version} | ${entry.license} |`),
    '',
    '## License texts',
    '',
    'Packages with the same text are listed together.',
    '',
  ];

  const groups = new Map();
  for (const entry of packages) {
    const key = entry.text;
    if (!groups.has(key)) groups.set(key, { license: entry.license, text: entry.text, names: [] });
    groups.get(key).names.push(`${entry.name} ${entry.version}`);
  }
  for (const group of groups.values()) {
    lines.push(`### ${group.license}: ${group.names.join(', ')}`, '', '```text', group.text, '```', '');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const text = render();
  if (process.argv.includes('--check')) {
    const current = existsSync(outPath) ? readFileSync(outPath, 'utf8') : '';
    if (current !== text) {
      console.error('THIRD-PARTY-NOTICES.md is out of date. Run "npm run build && npm run notices" and commit the result.');
      process.exit(1);
    }
    console.log('THIRD-PARTY-NOTICES.md is up to date.');
  } else {
    writeFileSync(outPath, text);
    console.log(`Wrote THIRD-PARTY-NOTICES.md (${bundledPackages().length} bundled packages).`);
  }
}
