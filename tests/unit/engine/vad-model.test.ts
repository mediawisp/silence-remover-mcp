import { createHash } from 'node:crypto';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EngineError } from '@/engine/errors';
import { SILERO_MODEL_SHA256, loadSileroWeights, modelPath } from '@/engine/vad-model';
import { useTempDirs } from '../../helpers/env';

const tmp = useTempDirs();
const root = process.cwd();

describe('bundled voice model', () => {
  it('has the checksum recorded in UPSTREAM.json (the copy of the web app) and in the file itself', async () => {
    const manifest = JSON.parse(await readFile(join(root, 'src', 'core', 'UPSTREAM.json'), 'utf8')) as { files: Record<string, string> };
    expect(manifest.files['assets/silero-vad-16k.bin']).toBe(SILERO_MODEL_SHA256);
    expect(
      createHash('sha256')
        .update(await readFile(modelPath()))
        .digest('hex'),
    ).toBe(SILERO_MODEL_SHA256);
  });

  it('is found from the source tree and loads', () => {
    expect(modelPath()).toBe(join(root, 'assets', 'silero-vad-16k.bin'));
    expect(() => loadSileroWeights()).not.toThrow();
    // Loading again is served from memory.
    expect(loadSileroWeights()).toBe(loadSileroWeights());
  });

  it('refuses a model whose bytes were changed, instead of silently cutting differently', async () => {
    const dir = await tmp.make();
    const copy = join(dir, 'silero-vad-16k.bin');
    await copyFile(modelPath(), copy);
    const bytes = await readFile(copy);
    const middle = bytes.length >> 1;
    bytes[middle] = bytes[middle]! ^ 0x01;
    await writeFile(copy, bytes);
    let error: unknown;
    try {
      loadSileroWeights(copy);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(EngineError);
    expect((error as EngineError).code).toBe('vad-model-invalid');
    expect((error as EngineError).message).toMatch(/does not match the expected checksum/);
    expect((error as EngineError).hint).toMatch(/threshold.*auto-noise-floor.*work without it/);
  });

  it('says so, and points at the modes that still work, when the file is missing', async () => {
    const dir = await tmp.make();
    let error: unknown;
    try {
      modelPath(dir);
    } catch (caught) {
      error = caught;
    }
    expect((error as EngineError).code).toBe('vad-model-invalid');
    expect((error as EngineError).message).toMatch(/missing from this installation/);
  });
});
