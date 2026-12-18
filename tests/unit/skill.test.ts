import { existsSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { LIMITS } from '@/core/audio';
import { helpFor } from '@/cli/help';
import { ENGINE_ERROR_CODES, analyzeFile, batchRemoveSilence, describePresets, removeSilenceFile } from '@/engine';
import { analyzeInput, batchInput, removeInput } from '@/mcp/schemas';
import { useTempDirs } from '../helpers/env';
import { buildMono } from '../helpers/signals';
import { writeWav } from '../helpers/wavfile';

/**
 * The Agent Skill is documentation that an AI model follows to the letter. A tool name, argument, result field, flag, number or
 * error code that is wrong in it sends the model down a path that does not exist, so everything it names is checked here
 * against the code.
 */
const SKILL_DIR = resolve(fileURLToPath(new URL('../../skills/audio-silence-remover', import.meta.url)));
const SKILL = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
const REFERENCE = readFileSync(join(SKILL_DIR, 'reference.md'), 'utf8');
const TOOLS = ['list_presets', 'analyze_silence', 'remove_silence', 'batch_remove_silence'];

const tmp = useTempDirs();

function frontmatter(text: string): { fields: Record<string, string>; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!match) throw new Error('SKILL.md has no frontmatter');
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split('\n')) {
    const field = /^([a-z-]+):\s*(.*)$/.exec(line);
    if (field) fields[field[1]!] = field[2]!;
  }
  return { fields, body: match[2]! };
}

/** Text in inline code spans, outside fenced code blocks. */
function codeSpans(text: string): string[] {
  const withoutFences = text.replace(/```[\s\S]*?```/g, '');
  return [...withoutFences.matchAll(/`([^`\n]+)`/g)].map((match) => match[1]!);
}

/** Every key of every object inside a value, however deep. */
function deepKeys(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) deepKeys(item, into);
  else if (value !== null && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) {
      into.add(key);
      deepKeys(inner, into);
    }
  }
  return into;
}

/** Names a skill may use for arguments and result fields: the ones the real calls take and return. */
const known = new Set<string>();
/** The columns of the CSV cut list: snake_case, but not tools. */
const csvColumns = new Set<string>();

beforeAll(async () => {
  for (const schema of [analyzeInput, removeInput, batchInput]) for (const key of Object.keys(schema.shape)) known.add(key);
  const dir = await tmp.make();
  const file = await writeWav(
    join(dir, 'talk.wav'),
    buildMono(16000, [
      { kind: 'tone', seconds: 1 },
      { kind: 'silence', seconds: 1.5 },
      { kind: 'tone', seconds: 1 },
    ]),
  );
  await writeFile(join(dir, 'broken.wav'), Buffer.from('not audio '.repeat(100)));
  const analysis = await analyzeFile({ inputPath: file, edlFormat: 'json' });
  const removal = await removeSilenceFile({ inputPath: file, outputPath: join(dir, 'out.wav'), edlPath: join(dir, 'cuts.json') });
  const dry = await removeSilenceFile({ inputPath: file, dryRun: true });
  const vad = await analyzeFile({ inputPath: file, mode: 'vad' });
  const batch = await batchRemoveSilence({ inputDir: dir, outputDir: join(dir, 'batch') });
  const edl = JSON.parse(analysis.edl!.content) as unknown;
  const csv = await analyzeFile({ inputPath: file, edlFormat: 'csv' });
  for (const column of csv.edl!.content.split('\n')[0]!.split(',')) csvColumns.add(column);
  for (const value of [analysis, removal, dry, vad, batch, edl, describePresets()]) deepKeys(value, known);
});

describe('the Agent Skill', () => {
  describe('metadata', () => {
    const { fields, body } = frontmatter(SKILL);

    it('is named like its folder, in the form skills require', () => {
      expect(fields.name).toBe('audio-silence-remover');
      expect(fields.name).toMatch(/^[a-z0-9-]{1,64}$/);
      expect(SKILL_DIR.endsWith(join('skills', fields.name!))).toBe(true);
    });

    it('has a description that says what it does and when to use it, in the third person, within the limit', () => {
      const description = fields.description!;
      expect(description.length).toBeGreaterThan(150);
      expect(description.length).toBeLessThanOrEqual(1024);
      expect(description).toMatch(/\bUse when\b/);
      expect(description).not.toMatch(/\b(I can|I will|you can|you should)\b/i);
      // What it is for, and what it is not for: the agent decides from this text alone.
      for (const word of ['silence', 'pauses', 'podcasts', 'MCP', 'CLI']) expect(description, word).toContain(word);
      expect(description).toMatch(/Not for background noise reduction, loudness normalization, EQ or video editing/);
    });

    it('is short enough to be read whole', () => {
      expect(SKILL.split('\n').length).toBeLessThan(500);
      expect(body.split('\n').length).toBeLessThan(200);
    });

    it('lets the agent load it on its own: it is not marked as explicit-only', () => {
      expect(fields['disable-model-invocation']).toBeUndefined();
    });
  });

  describe('links', () => {
    it('only links to files that exist, one level deep', () => {
      const links = [...SKILL.matchAll(/\]\((?!https?:|#)([^)]+)\)/g)].map((match) => match[1]!);
      expect(links).toContain('reference.md');
      for (const link of links) {
        expect(link.includes('/'), link).toBe(false);
        expect(existsSync(join(SKILL_DIR, link)), link).toBe(true);
      }
    });

    it('only links to anchors that are headings', () => {
      const headings = new Set(
        [...SKILL.matchAll(/^#{1,6} (.+)$/gm)].map((match) =>
          match[1]!
            .toLowerCase()
            .replace(/[^a-z0-9 -]/g, '')
            .replace(/ /g, '-'),
        ),
      );
      for (const anchor of [...SKILL.matchAll(/\]\(#([^)]+)\)/g)].map((match) => match[1]!)) expect(headings, anchor).toContain(anchor);
    });

    it('is shipped with the package', () => {
      const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { files: string[] };
      expect(pkg.files).toContain('skills');
    });
  });

  describe.each([
    ['SKILL.md', SKILL],
    ['reference.md', REFERENCE],
  ])('%s names only things that exist', (_name, text) => {
    it('tools', () => {
      const names = codeSpans(text).flatMap((span) => span.split(/[^A-Za-z0-9_]+/).filter((token) => /^[a-z]+(?:_[a-z]+)+$/.test(token)));
      for (const name of names.filter((candidate) => !csvColumns.has(candidate))) expect(TOOLS, name).toContain(name);
    });

    it('arguments and result fields', () => {
      const identifiers = codeSpans(text).flatMap((span) => span.split(/[^A-Za-z0-9]+/).filter((token) => /^[a-z]+(?:[A-Z][a-z0-9]*)+$/.test(token)));
      expect(identifiers.length).toBeGreaterThan(0);
      for (const identifier of identifiers) expect(known, identifier).toContain(identifier);
    });

    it('command line flags', () => {
      const help = ['analyze', 'remove', 'batch', 'presets', 'doctor', 'mcp'].map((command) => helpFor(command)).join('\n');
      const flags = [...text.matchAll(/(?<![\w-])(--[a-z][a-z-]*)/g)].map((match) => match[1]!);
      for (const flag of flags) expect(help, flag).toContain(flag);
    });

    it('presets, modes and operations', () => {
      const info = describePresets();
      const presets = info.presets.map((preset) => preset.id);
      const modes = info.modes.map((mode) => mode.id);
      const operations = info.operations.map((operation) => operation.id);
      for (const span of codeSpans(text)) {
        const bare = span.replace(/^"|"$/g, '');
        if (/^(natural|tight|gentle)-/.test(bare)) expect(presets, span).toContain(bare);
        if (/^(auto-noise-floor|vad)$/.test(bare)) expect(modes, span).toContain(bare);
        if (/^(trim-ends)$/.test(bare)) expect(operations, span).toContain(bare);
      }
    });
  });

  describe('SKILL.md as guidance', () => {
    it('mentions every tool', () => {
      for (const tool of TOOLS) expect(SKILL, tool).toContain(tool);
    });

    it('sends the agent to analyze before it writes, and never to force', () => {
      expect(SKILL.indexOf('analyze_silence')).toBeLessThan(SKILL.indexOf('remove_silence'));
      expect(SKILL).toMatch(/\*\*Analyze first\.\*\*/);
      expect(SKILL).toMatch(/Never pass `--force` unless the user asked/);
      expect(SKILL).toMatch(/never overwritten/);
    });

    it('keeps the non-goals and the order of a full cleanup', () => {
      expect(SKILL).toMatch(/denoise, trim silence, normalize loudness/);
      for (const topic of ['hiss', 'EQ', 'video']) expect(SKILL, topic).toContain(topic);
    });

    it('forbids voice detection for music and effects', () => {
      expect(SKILL).toMatch(/Never `vad`/);
    });

    it('points to the browser version only for a result that needs review, and once', () => {
      expect(SKILL.match(/https:\/\/mediawisp\.com\//g)).toHaveLength(1);
      expect(SKILL).toMatch(/When `needsReview` is true[\s\S]*https:\/\/mediawisp\.com\/[\s\S]*Mention it only then, once\./);
    });
  });

  describe('reference.md as documentation', () => {
    it('lists every limit and default exactly as the code has them', () => {
      for (const key of ['thresholdDbfs', 'minSilenceMs', 'retainedPauseMs', 'paddingMs', 'fadeMs', 'vadSensitivity'] as const) {
        const limit = LIMITS[key];
        const row = REFERENCE.split('\n').find((line) => line.startsWith(`| \`${key}\``));
        expect(row, key).toBeDefined();
        expect(row, key).toContain(`${limit.min} to ${limit.max}`);
      }
      expect(REFERENCE).toContain('0 to 1 (default 0.6)');
    });

    it('gives the three presets their real values', () => {
      for (const preset of describePresets().presets) {
        expect(REFERENCE, preset.id).toContain(`\`${preset.id}\` ${preset.thresholdDbfs} / ${preset.minSilenceMs} / ${preset.retainedPauseMs} / ${preset.paddingMs}`);
      }
    });

    it('explains every error code the tools can return', () => {
      const documented = new Set(codeSpans(REFERENCE).filter((span) => (ENGINE_ERROR_CODES as readonly string[]).includes(span)));
      for (const code of ENGINE_ERROR_CODES) expect(documented, code).toContain(code);
    });

    it('states the review rule the code uses', () => {
      expect(REFERENCE).toMatch(/more than 40% would be removed/);
    });
  });
});
