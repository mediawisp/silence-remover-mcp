#!/usr/bin/env node
/**
 * Checks that a release is consistent, and prints its release notes. Used by the release workflow and by the tests.
 *
 *   node scripts/release.mjs check            the version is the same in package.json, package-lock.json, server.json and CHANGELOG.md
 *   node scripts/release.mjs check v0.1.0     the same, and it is the version of the tag, and the changelog entry has a date
 *   node scripts/release.mjs notes v0.1.0     print the changelog entry of that version: the text of the GitHub release
 *
 * Exits with 1 and says what is wrong when something does not match.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (name) => JSON.parse(readFileSync(join(root, name), 'utf8'));
const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');

/** The heading line and the text of the changelog entry for a version, or null when there is none. */
export function changelogEntry(text, version) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`## [${version}]`));
  if (start === -1) return null;
  let end = lines.findIndex((line, index) => index > start && line.startsWith('## ['));
  if (end === -1) end = lines.length;
  return {
    heading: lines[start],
    body: lines
      .slice(start + 1, end)
      .join('\n')
      .trim(),
  };
}

export function problems(tag) {
  const found = [];
  const pkg = readJson('package.json');
  const lock = readJson('package-lock.json');
  const server = readJson('server.json');
  const version = pkg.version;
  const expect = (what, actual, wanted) => {
    if (actual !== wanted) found.push(`${what} is ${JSON.stringify(actual)}, expected ${JSON.stringify(wanted)}`);
  };

  expect('package-lock.json "version"', lock.version, version);
  expect('package-lock.json packages[""].version', lock.packages?.['']?.version, version);
  expect('server.json "version"', server.version, version);
  const npm = server.packages?.find((entry) => entry.registryType === 'npm');
  if (!npm) found.push('server.json has no npm package');
  else {
    expect('server.json npm package "version"', npm.version, version);
    expect('server.json npm package "identifier"', npm.identifier, pkg.name);
  }
  expect('server.json "name"', server.name, pkg.mcpName);

  const entry = changelogEntry(changelog, version);
  if (!entry) found.push(`CHANGELOG.md has no "## [${version}]" entry`);
  else if (entry.body === '') found.push(`the CHANGELOG.md entry for ${version} is empty`);

  if (tag !== undefined) {
    expect('the tag', tag, `v${version}`);
    if (entry && /unreleased/i.test(entry.heading)) found.push(`the CHANGELOG.md entry for ${version} still says "Unreleased": put the release date there`);
  }
  return found;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, tag] = process.argv.slice(2);
  if (command === 'check') {
    const found = problems(tag);
    if (found.length > 0) {
      for (const line of found) console.error(`release check: ${line}`);
      process.exit(1);
    }
    console.log(`release check: ok (${readJson('package.json').version}${tag ? `, tag ${tag}` : ''})`);
  } else if (command === 'notes' && tag) {
    const entry = changelogEntry(changelog, tag.replace(/^v/, ''));
    if (!entry) {
      console.error(`release notes: CHANGELOG.md has no entry for ${tag}`);
      process.exit(1);
    }
    console.log(entry.body);
  } else {
    console.error('usage: node scripts/release.mjs check [vX.Y.Z] | notes vX.Y.Z');
    process.exit(2);
  }
}
