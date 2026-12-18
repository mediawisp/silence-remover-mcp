import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { LIMITS } from '@/core/audio';
import { EXIT_CANCELLED, EXIT_FAILURE, EXIT_USAGE } from '@/cli/commands';
import { helpFor, TOP_HELP } from '@/cli/help';
import { FFMPEG_ENV, FFPROBE_ENV, MEMORY_ENV, describePresets } from '@/engine';
import { BASE_BYTES, PCM_PEAK_FACTOR, checkMemory } from '@/engine/memory';

/**
 * The README, the performance page, the registry entry, the changelog and the workflows are read by people and by tools that
 * act on them literally: a flag that does not exist, a preset value that is out of date or an action that is not pinned costs
 * somebody an afternoon. What they state about the code is checked here against the code.
 */
const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const read = (name: string): string => readFileSync(join(ROOT, name), 'utf8');
const json = <T>(name: string): T => JSON.parse(read(name)) as T;
const exec = promisify(execFile);

const PKG = json<{
  name: string;
  version: string;
  description: string;
  mcpName: string;
  homepage: string;
  license: string;
  bin: Record<string, string>;
  engines: { node: string };
  keywords: string[];
  repository: { url: string };
  bugs: { url: string };
  files: string[];
}>('package.json');
const SERVER = json<{
  $schema: string;
  name: string;
  title: string;
  description: string;
  version: string;
  websiteUrl: string;
  repository: { url: string; source: string };
  packages: Array<{
    registryType: string;
    registryBaseUrl: string;
    identifier: string;
    version: string;
    runtimeHint: string;
    transport: { type: string };
    environmentVariables: Array<{ name: string; description: string; isRequired: boolean }>;
  }>;
}>('server.json');

const README = read('README.md');
const PERFORMANCE = read('docs/performance.md');
const CHANGELOG = read('CHANGELOG.md');
const TOOLS = ['list_presets', 'analyze_silence', 'remove_silence', 'batch_remove_silence'];
const ENV_NAMES = new Set([MEMORY_ENV, FFMPEG_ENV, FFPROBE_ENV, 'MEDIAWISP_DEBUG']);

/** Pages of the browser version that exist, and that the README may link to. */
const SITE_PAGES = new Set(['/', '/batch-silence-remover', '/guides/remove-silence-from-podcast', '/guides/silence-remover-comparison']);

/** Text without fenced code blocks. */
const prose = (text: string): string => text.replace(/```[\s\S]*?```/g, '');
const fences = (text: string, language: string): string[] => [...text.matchAll(new RegExp('```' + language + '\\n([\\s\\S]*?)```', 'g'))].map((match) => match[1]!);
const headingAnchors = (text: string): Set<string> =>
  new Set(
    [...prose(text).matchAll(/^#{1,6} (.+)$/gm)].map((match) =>
      match[1]!
        .toLowerCase()
        .replace(/[^a-z0-9 -]/g, '')
        .replace(/ /g, '-'),
    ),
  );
const rows = (text: string, startsWith: string): string | undefined => text.split('\n').find((line) => line.startsWith(startsWith));
const section = (text: string, title: string): string => {
  const start = text.indexOf(`\n## ${title}\n`);
  if (start === -1) throw new Error(`no "## ${title}" section`);
  const end = text.indexOf('\n## ', start + 1);
  return text.slice(start, end === -1 ? undefined : end);
};

describe('README.md', () => {
  it('shows an MCP configuration that starts this package, in the shape clients take', () => {
    const [first] = fences(README, 'json');
    const config = JSON.parse(first!) as { mcpServers: Record<string, { command: string; args: string[] }> };
    expect(config.mcpServers['silence-remover']).toEqual({ command: 'npx', args: ['-y', PKG.name] });
    // The command help gives the same line to anybody who asks the program itself.
    expect(helpFor('mcp')).toContain(`{ "command": "npx", "args": ["-y", "${PKG.name}"] }`);
  });

  it('gives the same instructions for every client, with the same package name', () => {
    expect(README).toContain(`claude mcp add silence-remover -- npx -y ${PKG.name}`);
    expect(README).toContain(`args = ["-y", "${PKG.name}"]`);
    expect(README).toContain(`"args": ["-y", "${PKG.name}"] } } }`);
    expect(README).toContain(`npx -y ${PKG.name} presets`);
    for (const bin of Object.keys(PKG.bin)) expect(README, bin).toContain(bin);
  });

  it('names the Node version the package asks for', () => {
    const major = /^>=(\d+)$/.exec(PKG.engines.node)?.[1];
    expect(major).toBeDefined();
    expect(README).toContain(`Node.js ${major} or newer`);
  });

  it('lists exactly the tools the server has', () => {
    const table = section(README, 'Tools');
    const named = [...table.matchAll(/^\| `([a-z_]+)`/gm)].map((match) => match[1]!);
    expect(named).toEqual(TOOLS);
  });

  it('gives the presets their real values', () => {
    for (const preset of describePresets().presets) {
      const row = rows(README, `| \`${preset.id}\``);
      expect(row, preset.id).toBeDefined();
      const cells = row!.split('|').map((cell) => cell.trim());
      expect(cells[2], preset.id).toBe(`${preset.thresholdDbfs} dBFS`);
      expect(cells[3], preset.id).toBe(`${preset.minSilenceMs} ms`);
      expect(cells[4], preset.id).toBe(`${preset.retainedPauseMs} ms`);
      expect(cells[5], preset.id).toBe(`${preset.paddingMs} ms`);
      expect(cells[6], preset.id).toBe(`${preset.fadeMs} ms`);
    }
    expect(rows(README, `| \`${describePresets().defaults.preset}\``)).toContain('(default)');
  });

  it('states the allowed ranges as the code has them', () => {
    const settings = section(README, 'Settings').replace(/\s+/g, ' ');
    expect(settings).toContain(`threshold ${LIMITS.thresholdDbfs.min} to ${LIMITS.thresholdDbfs.max} dBFS`);
    expect(settings).toContain(`minimum pause ${LIMITS.minSilenceMs.min} to ${LIMITS.minSilenceMs.max} ms`);
    expect(settings).toContain(`kept pause ${LIMITS.retainedPauseMs.min} to ${LIMITS.retainedPauseMs.max} ms`);
    expect(settings).toContain(`padding ${LIMITS.paddingMs.min} to ${LIMITS.paddingMs.max} ms`);
    expect(settings).toContain(`fade ${LIMITS.fadeMs.min} to ${LIMITS.fadeMs.max} ms`);
  });

  it('describes the three modes and three operations that exist', () => {
    const info = describePresets();
    const settings = section(README, 'Settings');
    for (const mode of info.modes) expect(settings, mode.id).toContain(`\`${mode.id}\``);
    for (const operation of info.operations) expect(settings, operation.id).toContain(`\`${operation.id}\``);
    expect(info.modes).toHaveLength(3);
    expect(info.operations).toHaveLength(3);
  });

  it('only names command line flags that the help knows', () => {
    const help = [TOP_HELP, ...['analyze', 'remove', 'batch', 'presets', 'doctor', 'mcp'].map((command) => helpFor(command))].join('\n');
    const flags = new Set([...README.matchAll(/(?<![\w-])(--[a-z][a-z-]*)/g)].map((match) => match[1]!));
    expect(flags.size).toBeGreaterThan(8);
    // These belong to other programs (node, ffmpeg-style examples), not to this one.
    const foreign = new Set(['--permission', '--experimental-permission', '--allow-fs-read', '--allow-fs-write', '--map-root-user', '--net', '--global']);
    for (const flag of flags) if (!foreign.has(flag)) expect(help, flag).toContain(flag);
  });

  it('only names commands that exist', () => {
    const named = [...README.matchAll(/(?:@mediawisp\/silence-remover-mcp|mediawisp-silence|silence-remover-mcp) (analyze|remove|batch|presets|doctor|mcp)\b/g)].map(
      (match) => match[1]!,
    );
    expect(named.length).toBeGreaterThan(5);
    for (const command of named) expect(helpFor(command), command).toBeDefined();
  });

  it('only names environment variables that the code reads', () => {
    const named = new Set([...README.matchAll(/\bMEDIAWISP_[A-Z_]+\b/g)].map((match) => match[0]));
    expect(named.size).toBeGreaterThanOrEqual(4);
    for (const name of named) expect(ENV_NAMES, name).toContain(name);
  });

  it('states the exit codes the command line uses', () => {
    const line = README.split('\n').find((candidate) => candidate.startsWith('- Exit codes:'));
    expect(line).toBeDefined();
    expect(line).toContain('`0` done');
    expect(line).toContain(`\`${EXIT_FAILURE}\` failed`);
    expect(line).toContain(`\`${EXIT_USAGE}\` wrong usage`);
    expect(line).toContain(`\`${EXIT_CANCELLED}\` interrupted`);
  });

  it('shows the output of a real run, in the shape the program prints', () => {
    const [output] = fences(README, 'text');
    expect(output).toMatch(
      /^\/Users\/you\/Recordings\/episode\.wav\nInput {6}[\d.]+ s, wav, \d+ Hz, mono\nSettings {3}preset natural-podcast; volume threshold -40 dBFS; pauses of 700 ms or more are shortened to 300 ms\nResult {5}/,
    );
    expect(output).toMatch(/\nWrote \/Users\/you\/Recordings\/episode\.trimmed\.wav \(\d+ KB, wav\)\n/);
  });

  it('links only to files that exist and to headings that exist', () => {
    const targets = [...README.matchAll(/\]\((?!https?:|mailto:)([^)\s]+)\)/g)].map((match) => match[1]!);
    expect(targets.length).toBeGreaterThan(8);
    const anchors = headingAnchors(README);
    for (const target of targets) {
      if (target.startsWith('#')) expect(anchors, target).toContain(target.slice(1));
      else expect(existsSync(join(ROOT, target.split('#')[0]!)), target).toBe(true);
    }
  });

  it('links to the browser version only at pages that exist there, with more than one kind of link text', () => {
    const links = [...README.matchAll(/\[([^\]]+)\]\((https:\/\/mediawisp\.com[^)\s]*)\)/g)].map((match) => ({ text: match[1]!, path: new URL(match[2]!).pathname }));
    expect(links.length).toBeGreaterThanOrEqual(5);
    for (const link of links) expect(SITE_PAGES, link.path).toContain(link.path);
    const texts = links.map((link) => link.text.toLowerCase());
    expect(new Set(texts).size, 'the same words linked over and over look like spam to readers and to search engines').toBeGreaterThanOrEqual(links.length - 1);
    expect(links.some((link) => link.path !== '/')).toBe(true);
  });

  it('only uses the other external links it needs', () => {
    const hosts = new Set([...README.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)].map((match) => new URL(match[1]!).host));
    const allowed = new Set(['mediawisp.com', 'github.com', 'www.npmjs.com', 'img.shields.io', 'nodejs.org']);
    for (const host of hosts) expect(allowed, host).toContain(host);
  });

  it('keeps its promises about privacy where the code can be checked', () => {
    expect(PKG.license).toBe('MIT');
    expect(read('LICENSE')).toMatch(/^MIT License/);
    expect(README).toContain('no network requests and no telemetry');
    expect(PKG.description).toMatch(/no uploads, no telemetry/);
    expect('dependencies' in (PKG as object)).toBe(false);
  });
});

describe('the speed and memory figures', () => {
  const START = '<!-- bench:start -->';
  const END = '<!-- bench:end -->';
  const bench = PERFORMANCE.slice(PERFORMANCE.indexOf(START) + START.length, PERFORMANCE.indexOf(END));
  /** The rows of the measurement tables with the padding Prettier adds to align the columns taken out. */
  const tableRows = (text: string): string[] =>
    text
      .split('\n')
      .filter((line) => /^\| .* \| `(analyze|remove)/.test(line))
      .map((line) =>
        line
          .split('|')
          .map((cell) => cell.trim())
          .join('|'),
      );

  it('are in the performance page, between the markers the benchmark script rewrites', () => {
    expect(PERFORMANCE).toContain(START);
    expect(PERFORMANCE).toContain(END);
    expect(bench).toMatch(/Measured \d{4}-\d{2}-\d{2} with @mediawisp\/silence-remover-mcp \d+\.\d+\.\d+ on /);
    expect(tableRows(bench).length).toBeGreaterThanOrEqual(12);
  });

  it('were measured on this version, or the benchmark has to be run again', () => {
    expect(bench).toContain(`with ${PKG.name} ${PKG.version} on`);
  });

  it('appear in the README exactly as measured', () => {
    const shown = tableRows(section(README, 'Speed and memory'));
    expect(shown.length).toBeGreaterThanOrEqual(4);
    const measured = new Set(tableRows(bench));
    for (const row of shown) expect(measured, row).toContain(row);
  });

  it('do not describe a machine that is not the one measured', () => {
    const machine = /on ([^,]+), (\d+) cores, (\d+) GB RAM, ([a-z0-9/]+), Node v(\d+)\.[\d.]+/.exec(bench);
    expect(machine, 'the benchmark header names the machine').not.toBeNull();
    expect(README).toContain(`on one machine (${machine![1]}, ${machine![2]} cores, ${machine![3]} GB, Node ${machine![5]})`);
  });

  it('give the memory limit and estimate the code uses', () => {
    expect(PERFORMANCE).toContain(`estimated peak = decoded audio x ${PCM_PEAK_FACTOR} + ${BASE_BYTES / 1024 ** 2} MiB`);
    const mib = 1024 ** 2;
    const sixteenGb = 16 * 1024 ** 3;
    const limit = Math.round(Math.min(8 * 1024 ** 3, Math.max(1024 ** 3, sixteenGb * 0.4)));
    const minutes = checkMemory({ frames: 1, channels: 2, sampleRate: 44100 }, limit).maxMinutes;
    expect(PERFORMANCE).toContain(`up to about ${minutes} minutes of stereo 44.1 kHz audio`);

    // "Estimate used for the limit" is computed, never typed in by hand.
    const memory = section(PERFORMANCE, 'Memory');
    const table = memory.split('\n').filter((line) => /^\|\s*\d+ min .*\|\s*\d+ MiB\s*\|\s*\d+ MiB\s*\|\s*\d+ MiB\s*\|\s*\d+ MiB\s*\|$/.test(line));
    expect(table).toHaveLength(6);
    for (const row of table) {
      const [name, decoded, thresholdPeak, vadPeak, estimate] = row
        .split('|')
        .slice(1, 6)
        .map((cell) => cell.trim());
      const [, minutesText, kind] = /^(\d+) min (.*)$/.exec(name!)!;
      const channels = /stereo/.test(kind!) ? 2 : 1;
      const rate = /(\d+(?:\.\d+)?) kHz/.exec(kind!)![1]!;
      const frames = Math.round((Number(minutesText) === 60 ? 59.92 : Number(minutesText)) * 60 * Number(rate) * 1000);
      const check = checkMemory({ frames, channels, sampleRate: Number(rate) * 1000 }, 64 * 1024 ** 3);
      expect(Number.parseInt(decoded!, 10), name).toBe(Math.round(check.pcmBytes / mib));
      expect(Number.parseInt(estimate!, 10), name).toBe(Math.round(check.peakBytes / mib));
      // The estimate must be a promise: above both measured peaks, with the margin the memory test insists on.
      expect(check.peakBytes, name).toBeGreaterThanOrEqual(Math.max(Number.parseInt(thresholdPeak!, 10), Number.parseInt(vadPeak!, 10)) * mib * 1.1);
    }
  });
});

describe('server.json (the MCP Registry entry)', () => {
  const npm = SERVER.packages[0]!;

  it('names this package and this version, and the package says it is this server', () => {
    expect(SERVER.$schema).toBe('https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
    expect(SERVER.name).toBe(PKG.mcpName);
    expect(SERVER.name).toMatch(/^io\.github\.mediawisp\/[a-z0-9-]+$/);
    expect(SERVER.version).toBe(PKG.version);
    expect(SERVER.packages).toHaveLength(1);
    expect(npm.registryType).toBe('npm');
    expect(npm.registryBaseUrl).toBe('https://registry.npmjs.org');
    expect(npm.identifier).toBe(PKG.name);
    expect(npm.version).toBe(PKG.version);
    expect(npm.runtimeHint).toBe('npx');
    expect(npm.transport).toEqual({ type: 'stdio' });
  });

  it('stays within the limits of the registry, and says the same as the package', () => {
    expect(SERVER.description.length).toBeGreaterThan(0);
    expect(SERVER.description.length).toBeLessThanOrEqual(100);
    expect(SERVER.title.length).toBeLessThanOrEqual(100);
    expect(SERVER.websiteUrl).toBe(PKG.homepage);
    expect(`git+${SERVER.repository.url}.git`).toBe(PKG.repository.url);
    expect(SERVER.repository.source).toBe('github');
  });

  it('declares the environment variables the code reads, all optional', () => {
    const names = npm.environmentVariables.map((variable) => variable.name);
    expect(names.sort()).toEqual([FFMPEG_ENV, FFPROBE_ENV, MEMORY_ENV].sort());
    for (const variable of npm.environmentVariables) {
      expect(variable.isRequired, variable.name).toBe(false);
      expect(variable.description.length, variable.name).toBeGreaterThan(20);
    }
  });

  it('is a file of the repository only: the registry reads mcpName from the published package', () => {
    expect(PKG.files).not.toContain('server.json');
  });
});

describe('package.json as a listing', () => {
  it('points people to the right places', () => {
    expect(PKG.homepage).toBe('https://mediawisp.com/');
    expect(PKG.repository.url).toBe('git+https://github.com/mediawisp/silence-remover-mcp.git');
    expect(PKG.bugs.url).toBe('https://github.com/mediawisp/silence-remover-mcp/issues');
    expect(PKG.name).toBe('@mediawisp/silence-remover-mcp');
    expect(Object.keys(PKG.bin).sort()).toEqual(['mediawisp-silence', 'silence-remover-mcp']);
  });

  it('has the keywords that people and directories search for', () => {
    for (const keyword of ['mcp', 'mcp-server', 'model-context-protocol', 'agent-skills', 'silence-remover', 'silero-vad', 'audio'])
      expect(PKG.keywords, keyword).toContain(keyword);
  });
});

describe('the release files agree with each other', () => {
  it('release check passes for the version in package.json', async () => {
    const { stdout } = await exec(process.execPath, ['scripts/release.mjs', 'check'], { cwd: ROOT });
    expect(stdout).toContain(`release check: ok (${PKG.version})`);
  });

  it('release check refuses a tag that is not this version, and an entry that is still unreleased', async () => {
    const failure = await exec(process.execPath, ['scripts/release.mjs', 'check', 'v0.0.0-wrong'], { cwd: ROOT }).then(
      () => null,
      (error: { code?: number; stderr?: string }) => error,
    );
    expect(failure?.code).toBe(1);
    expect(failure?.stderr).toContain(`the tag is "v0.0.0-wrong", expected "v${PKG.version}"`);
    if (/^## \[[^\]]+\] - Unreleased/m.test(CHANGELOG)) expect(failure?.stderr).toContain('still says "Unreleased"');
  });

  it('release notes are the changelog entry of the version', async () => {
    const { stdout } = await exec(process.execPath, ['scripts/release.mjs', 'notes', `v${PKG.version}`], { cwd: ROOT });
    expect(stdout.trim().length).toBeGreaterThan(200);
    for (const tool of TOOLS) expect(stdout, tool).toContain(tool);
  });

  it('the changelog keeps the format its header promises: newest first, one heading per version', () => {
    const headings = [...CHANGELOG.matchAll(/^## \[([^\]]+)\](?: - (.+))?$/gm)];
    expect(headings.length).toBeGreaterThan(0);
    expect(headings[0]![1]).toBe(PKG.version);
    for (const heading of headings) expect(heading[2], heading[1]).toMatch(/^(\d{4}-\d{2}-\d{2}|Unreleased)$/);
    expect(new Set(headings.map((heading) => heading[1])).size).toBe(headings.length);
  });
});

describe('the GitHub workflows', () => {
  const dir = join(ROOT, '.github', 'workflows');
  const files = readdirSync(dir).filter((name) => name.endsWith('.yml'));
  const workflows = files.map((name) => ({ name, text: readFileSync(join(dir, name), 'utf8') }));

  it('exist: CI on every push and pull request, and a release on version tags', () => {
    expect(files.sort()).toEqual(['ci.yml', 'release.yml']);
    const ci = workflows.find((workflow) => workflow.name === 'ci.yml')!.text;
    const release = workflows.find((workflow) => workflow.name === 'release.yml')!.text;
    expect(ci).toMatch(/on:\n {2}push:\n {4}branches: \[main\]\n {2}pull_request:/);
    expect(release).toMatch(/on:\n {2}push:\n {4}tags: \['v\*\.\*\.\*'\]/);
    expect(release).not.toMatch(/pull_request/);
  });

  it('pin every action to a full commit hash, with the version it is in a comment', () => {
    for (const { name, text } of workflows) {
      const uses = [...text.matchAll(/^\s*- uses: (\S+)(?: # (.+))?$/gm)];
      expect(uses.length, name).toBeGreaterThan(0);
      for (const use of uses) {
        expect(use[1], `${name}: ${use[1]}`).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
        expect(use[2], `${name}: ${use[1]}`).toMatch(/^v\d+\.\d+\.\d+$/);
      }
    }
  });

  it('start with no permissions beyond reading, and only the release job may write', () => {
    for (const { name, text } of workflows) {
      expect(text, name).toMatch(/^permissions:\n {2}contents: read$/m);
      expect(text, name).not.toMatch(/pull_request_target/);
      expect(text, name).not.toMatch(/\$\{\{ *(github\.event\.(issue|pull_request|comment|head_commit)|github\.head_ref)/);
    }
    const ci = workflows.find((workflow) => workflow.name === 'ci.yml')!.text;
    expect(ci).not.toMatch(/contents: write|id-token|secrets\./);
    const release = workflows.find((workflow) => workflow.name === 'release.yml')!.text;
    expect(release).toMatch(/contents: write/);
    expect(release).toMatch(/id-token: write/);
    expect(release).toMatch(/npm publish --provenance --access public/);
  });

  it('do not leave a token in the checkout, and run what the maintainers run', () => {
    for (const { name, text } of workflows) {
      expect(text, name).toContain('persist-credentials: false');
      expect(text, name).toContain('run: npm ci');
      expect(text, name).toContain('npm run check');
      expect(text, name).toContain('npm run test:e2e');
    }
  });

  it('test the Node versions the package supports', () => {
    const ci = workflows.find((workflow) => workflow.name === 'ci.yml')!.text;
    const major = Number(/^>=(\d+)$/.exec(PKG.engines.node)![1]);
    expect(ci).toContain(`node: ${major}`);
    expect(ci).toMatch(/ubuntu-latest/);
    expect(ci).toMatch(/macos-latest/);
  });

  it('keep the dependency updates for the shipped libraries separate from the tooling', () => {
    const dependabot = read('.github/dependabot.yml');
    expect(dependabot).toContain('github-actions');
    expect(dependabot).toContain("patterns: ['@modelcontextprotocol/*', 'zod']");
  });
});

describe('SECURITY.md and RELEASING.md', () => {
  const SECURITY = read('SECURITY.md');
  const RELEASING = read('RELEASING.md');

  it('tell people where to report, and which tests back up what is promised', () => {
    expect(SECURITY).toContain('hello@mediawisp.com');
    expect(SECURITY).toContain('Report a vulnerability');
    for (const file of SECURITY.match(/tests\/[\w./-]+\.ts/g) ?? []) expect(existsSync(join(ROOT, file)), file).toBe(true);
    expect((SECURITY.match(/tests\/[\w./-]+\.ts/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it('only point to files and scripts that exist', () => {
    const scripts = (json<{ scripts: Record<string, string> }>('package.json').scripts ?? {}) as Record<string, string>;
    for (const name of RELEASING.matchAll(/npm run ([\w:-]+)/g)) expect(Object.keys(scripts), name[1]).toContain(name[1]);
    for (const file of RELEASING.matchAll(/(?:node )?(scripts\/[\w.-]+\.mjs)/g)) expect(existsSync(join(ROOT, file[1]!)), file[1]).toBe(true);
    expect(existsSync(join(ROOT, '.github', 'workflows', 'release.yml'))).toBe(true);
  });
});
