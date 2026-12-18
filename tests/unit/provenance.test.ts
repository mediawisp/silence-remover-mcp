import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();

describe('audio core provenance', () => {
  it('src/core and the weights are still the unmodified copy of the web app recorded in UPSTREAM.json', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'src', 'core', 'UPSTREAM.json'), 'utf8')) as { commit: string; files: Record<string, string> };
    expect(manifest.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(Object.keys(manifest.files).length).toBeGreaterThan(15);
    // The script is the single implementation of the check, so the tests and `npm run verify-core` cannot disagree.
    const run = () => execFileSync(process.execPath, [join(root, 'scripts', 'sync-core.mjs'), '--verify'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    expect(run()).toMatch(/files match the recorded upstream copy/);
  });

  it('ships the licence of the model next to the weights', () => {
    expect(existsSync(join(root, 'assets', 'SILERO-LICENSE.txt'))).toBe(true);
    expect(readFileSync(join(root, 'assets', 'SILERO-LICENSE.txt'), 'utf8')).toMatch(/MIT License/);
  });
});
