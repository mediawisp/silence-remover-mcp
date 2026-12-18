import { DEFAULT_PRESET_ID, LIMITS, PRESETS, type CutOperation, type DetectionMode, type PresetId } from '../core/audio';
import { WEBSITE } from '../version';
import { REVIEW_REMOVED_RATIO } from './result';

const PRESET_TEXT: Record<PresetId, { name: string; description: string }> = {
  'natural-podcast': { name: 'Natural podcast', description: 'Keeps conversational breath and natural pauses. The default; a good start for podcasts and interviews.' },
  'tight-narration': { name: 'Tight narration', description: 'Crisp pacing for voiceovers and tutorials.' },
  'gentle-interview': { name: 'Gentle interview', description: 'Conservative threshold for quiet speakers; keeps longer pauses.' },
};

const MODE_GUIDE: Record<DetectionMode, { name: string; how: string; useWhen: string; avoidWhen: string; speed: string }> = {
  threshold: {
    name: 'Volume threshold',
    how: 'A pause is any stretch quieter than thresholdDbfs that lasts at least minSilenceMs.',
    useWhen: 'Clean recordings with a quiet room: podcasts, narration, lectures, screen recordings.',
    avoidWhen: 'Steady background noise or a music bed is louder than the threshold, so nothing counts as silence (use "vad").',
    speed: 'fastest',
  },
  'auto-noise-floor': {
    name: 'Auto noise floor',
    how: "Measures the recording's own noise floor and sets the threshold just above it. It reports how confident the estimate is.",
    useWhen: 'Recordings of unknown level or quality, and batches where one fixed threshold does not suit every file.',
    avoidWhen: 'Continuous speech with almost no pauses, or music: the estimate is then flagged low-confidence (switch to "vad" or "threshold").',
    speed: 'fast',
  },
  vad: {
    name: 'Voice detection',
    how: 'Silero VAD v6, a small speech model that runs locally. Anything that is not speech counts as a pause; thresholdDbfs is not used. vadSensitivity trades cut tightness against protecting soft speech.',
    useWhen: 'Steady background noise, hiss or quiet music under the speech, where a volume threshold finds nothing to cut.',
    avoidWhen: 'Music, singing or sound effects that must stay: they are not speech, so they would be cut.',
    speed: 'slower: it runs a neural network, about 80x real time on an Apple M2 Pro (an hour of audio in under a minute); the other modes take seconds',
  },
};

const OPERATION_GUIDE: Record<CutOperation, string> = {
  shorten: 'Shorten long pauses to retainedPauseMs (the default).',
  remove: 'Remove long pauses completely, keeping only paddingMs on each side of the cut.',
  'trim-ends': 'Only trim the silence at the start and the end of the file (see trimHead, trimTail); pauses inside are left alone.',
};

/** Everything a caller needs to choose settings: presets, ranges, when to use which mode, and when a result should be reviewed. */
export function describePresets() {
  return {
    presets: PRESETS.map((preset) => ({ id: preset.id, name: PRESET_TEXT[preset.id].name, description: PRESET_TEXT[preset.id].description, ...preset.config })),
    defaults: { preset: DEFAULT_PRESET_ID, mode: 'threshold' as DetectionMode, operation: 'shorten' as CutOperation, trimHead: true, trimTail: true, vadSensitivity: 0.6 },
    limits: {
      thresholdDbfs: { ...LIMITS.thresholdDbfs, unit: 'dBFS' },
      minSilenceMs: { ...LIMITS.minSilenceMs, unit: 'ms' },
      retainedPauseMs: { ...LIMITS.retainedPauseMs, unit: 'ms' },
      paddingMs: { ...LIMITS.paddingMs, unit: 'ms' },
      fadeMs: { ...LIMITS.fadeMs, unit: 'ms' },
      vadSensitivity: { ...LIMITS.vadSensitivity, unit: 'ratio, higher keeps more soft speech' },
    },
    modes: (Object.keys(MODE_GUIDE) as DetectionMode[]).map((id) => ({ id, ...MODE_GUIDE[id] })),
    operations: (Object.keys(OPERATION_GUIDE) as CutOperation[]).map((id) => ({ id, description: OPERATION_GUIDE[id] })),
    review: {
      rule: `needsReview is true when more than ${Math.round(REVIEW_REMOVED_RATIO * 100)}% of the recording would be removed, or (mode "auto-noise-floor") when the noise floor estimate is low-confidence.`,
      whatToDo: `Report the share removed and the reason to the person, and suggest checking the cuts on the waveform at ${WEBSITE} (local in the browser, with A/B listening).`,
    },
    notThisTool: ['Background noise reduction (hiss or hum while speaking)', 'Loudness normalization, compression or EQ', 'Video timeline editing or cloud-hosted storage'],
  };
}
