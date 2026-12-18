import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeFile, removeSilenceFile } from '@/engine/jobs';
import { probeWavFile } from '@/engine/wav-file';
import { useTempDirs } from '../../helpers/env';

/**
 * Real recordings are not part of the repository. Point this variable at any WAV of a person speaking with a few pauses
 * (a minute or less is plenty) to check the detectors on what they were built for:
 *
 *   MEDIAWISP_TEST_SPEECH_WAV=/path/to/speech.wav npm test
 */
const speech = process.env.MEDIAWISP_TEST_SPEECH_WAV;
const tmp = useTempDirs();

describe.skipIf(!speech)('on a real recording of speech', () => {
  it('finds pauses in every mode, and the three modes broadly agree', async () => {
    const threshold = await analyzeFile({ inputPath: speech! });
    const auto = await analyzeFile({ inputPath: speech!, mode: 'auto-noise-floor' });
    const vad = await analyzeFile({ inputPath: speech!, mode: 'vad' });

    for (const result of [threshold, auto, vad]) {
      expect(result.result.cutCount).toBeGreaterThanOrEqual(1);
      expect(result.result.removedPercent).toBeGreaterThan(3);
      expect(result.result.removedPercent).toBeLessThan(60);
      expect(result.needsReview).toBe(false);
    }
    expect(vad.speechPercent).toBeGreaterThan(20);
    expect(vad.speechPercent).toBeLessThan(97);
    expect(Math.abs(vad.result.removedPercent - threshold.result.removedPercent)).toBeLessThan(25);
  });

  it('writes a file of exactly the planned length in voice-detection mode', async () => {
    const dir = await tmp.make();
    const result = await removeSilenceFile({ inputPath: speech!, mode: 'vad', outputPath: join(dir, 'out.wav') });
    const info = await probeWavFile(result.outputPath!);
    expect(info!.frames / info!.sampleRate).toBeCloseTo(result.result.resultSeconds, 2);
    expect(result.result.resultSeconds).toBeLessThan(result.result.originalSeconds);
  });

  it('is deterministic: the same settings give the same cuts and the same bytes', async () => {
    const dir = await tmp.make();
    const first = await removeSilenceFile({ inputPath: speech!, outputPath: join(dir, 'a.wav') });
    const second = await removeSilenceFile({ inputPath: speech!, outputPath: join(dir, 'b.wav') });
    expect(second.cuts).toEqual(first.cuts);
    expect(second.outputBytes).toBe(first.outputBytes);
  });
});
