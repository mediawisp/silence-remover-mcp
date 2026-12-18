import {
  MEMORY_ENV,
  REVIEW_REMOVED_RATIO,
  cutsText,
  formatSeconds,
  type AnalyzeResult,
  type BatchResult,
  type PlanReport,
  type RemoveResult,
  type Settings,
  type describePresets,
} from '../engine';
import { WEBSITE } from '../version';

/** A file's size the way a file manager shows it. */
export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'] as const;
  let value = bytes / 1024;
  let index = 0;
  // 1023.9 KB rounds to "1024 KB": say 1 MB instead.
  while (index < units.length - 1 && Math.round(value) >= 1024) {
    value /= 1024;
    index += 1;
  }
  const unit = units[index]!;
  if (unit === 'KB') return `${Math.round(value)} KB`;
  if (unit === 'GB') return `${value.toFixed(2)} GB`;
  return Math.round(value * 10) / 10 < 10 ? `${value.toFixed(1)} MB` : `${Math.round(value)} MB`;
}

/** `m:ss.mmm`, or `h:mm:ss.mmm` from an hour up: the way editors show positions. */
export function clock(seconds: number): string {
  const totalMs = Math.round(Math.max(0, seconds) * 1000);
  const hours = Math.floor(totalMs / 3_600_000);
  const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
  const rest = (totalMs % 60_000) / 1000;
  const secs = rest.toFixed(3).padStart(6, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${secs}` : `${minutes}:${secs}`;
}

/* ---------------------------------------------------------------------------------------------- */
/* The engine speaks in tool parameter names; the command line has flags                           */
/* ---------------------------------------------------------------------------------------------- */

const FLAG_NAMES: Record<string, string> = {
  thresholdDbfs: '--threshold',
  minSilenceMs: '--min-silence',
  retainedPauseMs: '--keep-pause',
  paddingMs: '--padding',
  fadeMs: '--fade',
  vadSensitivity: '--vad-sensitivity',
  outputPath: '--output',
  outputDir: '--out-dir',
  outputFormat: '--format',
  edlPath: '--edl',
  edlFormat: '--edl-format',
  bitrateKbps: '--bitrate',
  maxCuts: '--max-cuts',
  dryRun: '--dry-run',
  includeFileName: '--include-file-name',
  trimHead: '--no-trim-head',
  trimTail: '--no-trim-tail',
  extensions: '--ext',
  continueOnError: '--stop-on-error',
};

/**
 * Error messages and hints come from the engine, which names things the way the MCP tools do. Say it in command-line terms.
 * Quoted text is left alone: that is where file names appear, and a file may well be called "dryRun.wav".
 */
export function forCommandLine(text: string): string {
  return text
    .split(/("[^"]*")/)
    .map((part, index) => (index % 2 === 1 ? part : translate(part)))
    .join('');
}

function translate(text: string): string {
  return text
    .replace(/use batch_remove_silence with inputDir for a whole folder/g, 'use the "batch" command for a whole folder')
    .replace(
      /Use an absolute path: relative paths are resolved against the working directory of this process, which is often not the project folder\./g,
      'Check the spelling. A relative path starts from the folder you are in.',
    )
    .replace(/\b(preset|mode|operation) must be one of\b/g, '--$1 must be one of')
    .replace(new RegExp(`\\b${MEMORY_ENV}\\b`, 'g'), '--max-memory-mb')
    .replace(/\bbatch_remove_silence\b/g, 'batch')
    .replace(/\bremove_silence\b/g, 'remove')
    .replace(/\banalyze_silence\b/g, 'analyze')
    .replace(
      /\b(thresholdDbfs|minSilenceMs|retainedPauseMs|paddingMs|fadeMs|vadSensitivity|outputPath|outputDir|outputFormat|edlPath|edlFormat|bitrateKbps|maxCuts|dryRun|includeFileName|trimHead|trimTail|extensions|continueOnError)\b/g,
      (name) => FLAG_NAMES[name] ?? name,
    )
    .replace(/\binputPath\b/g, 'the input file')
    .replace(/\binputDir\b/g, 'the folder');
}

/* ---------------------------------------------------------------------------------------------- */
/* Reports                                                                                         */
/* ---------------------------------------------------------------------------------------------- */

function describeMode(settings: Settings, thresholdDbUsed: number | null): string {
  switch (settings.mode) {
    case 'vad':
      return `voice detection (sensitivity ${settings.vadSensitivity})`;
    case 'auto-noise-floor':
      return `automatic noise floor (threshold ${thresholdDbUsed} dBFS)`;
    default:
      return `volume threshold ${thresholdDbUsed} dBFS`;
  }
}

function describeOperation(settings: Settings): string {
  switch (settings.operation) {
    case 'shorten':
      return `pauses of ${settings.minSilenceMs} ms or more are shortened to ${settings.effectiveRetainedPauseMs} ms`;
    case 'remove':
      return `pauses of ${settings.minSilenceMs} ms or more are cut out (${settings.paddingMs} ms stay on each side)`;
    default: {
      const ends = [settings.trimHead ? 'start' : null, settings.trimTail ? 'end' : null].filter(Boolean).join(' and ');
      return ends ? `only the ${ends} of the recording ${ends.includes('and') ? 'are' : 'is'} trimmed` : 'nothing is trimmed';
    }
  }
}

function indent(label: string, text: string): string {
  return `${label.padEnd(10)} ${text}`;
}

function planLines(report: PlanReport): string[] {
  const { input, settings, result, cuts } = report;
  const lines = [
    `${input.path}`,
    indent(
      'Input',
      `${formatSeconds(input.durationSeconds)}, ${input.container}, ${input.sampleRate} Hz, ${input.sourceChannels === 1 ? 'mono' : `${input.sourceChannels} channels`}${input.decoder === 'ffmpeg' ? ' (decoded with ffmpeg)' : ''}`,
    ),
    indent(
      'Settings',
      `${settings.preset === 'custom' ? `custom (based on ${settings.basePreset})` : `preset ${settings.preset}`}; ${describeMode(settings, report.thresholdDbUsed)}; ${describeOperation(settings)}`,
    ),
    indent(
      'Result',
      `${formatSeconds(result.resultSeconds)} instead of ${formatSeconds(result.originalSeconds)}: ${formatSeconds(result.removedSeconds)} removed (${result.removedPercent}%) in ${cutsText(result.cutCount)}${result.cutCount > 0 ? `, the longest ${formatSeconds(result.longestCutSeconds)}` : ''}`,
    ),
  ];
  if (report.noiseFloor.usedForDetection || report.noiseFloor.lowConfidence) {
    const floor = report.noiseFloor;
    lines.push(
      indent('Noise', `quietest 10% about ${floor.p10Dbfs} dBFS, median ${floor.p50Dbfs} dBFS; estimate ${floor.lowConfidence ? `uncertain (${floor.reason})` : 'confident'}`),
    );
  }
  if (report.speechPercent !== null) lines.push(indent('Speech', `${report.speechPercent}% of the recording`));
  if (cuts.items.length > 0) {
    lines.push('', cuts.shown < cuts.total ? `Cuts (first ${cuts.shown} of ${cuts.total}):` : 'Cuts:');
    cuts.items.forEach((cut, index) => {
      lines.push(
        `  ${String(index + 1).padStart(String(cuts.shown).length)}  ${clock(cut.startSeconds)} - ${clock(cut.endSeconds)}  ${formatSeconds(cut.durationSeconds)}${cut.position === 'inside' ? '' : `  (${cut.position} of the file)`}`,
      );
    });
    if (cuts.shown < cuts.total) lines.push(`  ... and ${cuts.total - cuts.shown} more (see --max-cuts, or --edl to write them all to a file)`);
  }
  return lines;
}

function adviceLines(report: Pick<PlanReport, 'reviewAdvice' | 'warnings'>): string[] {
  const lines: string[] = [];
  if (report.reviewAdvice) lines.push('', `Worth a look: ${forCommandLine(report.reviewAdvice)}`);
  for (const warning of report.warnings) lines.push(`Note: ${forCommandLine(warning)}`);
  return lines;
}

const timingLine = (result: AnalyzeResult | RemoveResult): string => `Took ${formatSeconds(result.timings.totalMs / 1000)} (${result.timings.realtimeFactor}x real time).`;

export function renderAnalyze(result: AnalyzeResult, edlPath: string | null): string {
  const lines = [...planLines(result), ...adviceLines(result)];
  if (edlPath) lines.push('', `Cut list written to ${edlPath}`);
  else if (result.edl) lines.push('', `Cut list (${result.edl.format}):`, result.edl.content.trimEnd());
  lines.push('', timingLine(result));
  return `${lines.join('\n')}\n`;
}

export function renderRemove(result: RemoveResult): string {
  const lines = [...planLines(result)];
  lines.push('');
  if (result.dryRun) lines.push(`Dry run: no audio was written. It would go to ${result.wouldWritePath}`);
  else lines.push(`Wrote ${result.outputPath} (${fileSize(result.outputBytes ?? 0)}, ${result.outputFormat})`);
  if (result.edlPath) lines.push(`Cut list written to ${result.edlPath}`);
  lines.push(...adviceLines(result), '', timingLine(result));
  return `${lines.join('\n')}\n`;
}

export function renderBatch(result: BatchResult): string {
  const width = String(result.total).length;
  const lines: string[] = [];
  result.files.forEach((file, index) => {
    const position = `[${String(index + 1).padStart(width)}/${result.total}]`;
    switch (file.status) {
      case 'done':
        lines.push(
          `${position} done     ${file.inputPath}\n${' '.repeat(position.length + 10)}${formatSeconds(file.originalSeconds ?? 0)} -> ${formatSeconds(file.resultSeconds ?? 0)} (${file.removedPercent}% removed, ${cutsText(file.cuts ?? 0)})${file.needsReview ? `  REVIEW: ${file.reviewReason}` : ''}\n${' '.repeat(position.length + 10)}-> ${file.outputPath}`,
        );
        break;
      case 'skipped':
        lines.push(`${position} skipped  ${file.inputPath}\n${' '.repeat(position.length + 10)}the result already exists (use --force to replace it)`);
        break;
      default:
        lines.push(
          `${position} FAILED   ${file.inputPath}\n${' '.repeat(position.length + 10)}${file.error?.code}: ${forCommandLine(file.error?.message ?? '')}${file.error?.hint ? `\n${' '.repeat(position.length + 10)}${forCommandLine(file.error.hint)}` : ''}`,
        );
    }
  });
  const pending = result.total - result.files.length;
  if (pending > 0)
    lines.push(`${pending} more ${pending === 1 ? 'file was' : 'files were'} not processed (${result.stoppedBecause === 'cancelled' ? 'cancelled' : 'stopped after an error'}).`);
  lines.push('', result.summary);
  if (result.reviewAdvice) lines.push(`Worth a look (${result.needsReview.length} ${result.needsReview.length === 1 ? 'file' : 'files'}): ${forCommandLine(result.reviewAdvice)}`);
  return `${lines.join('\n')}\n`;
}

export function renderPresets(info: ReturnType<typeof describePresets>): string {
  const lines: string[] = ['Presets (--preset):'];
  for (const preset of info.presets) {
    const isDefault = preset.id === info.defaults.preset;
    lines.push(
      `  ${preset.id}${isDefault ? ' (default)' : ''}`,
      `      ${preset.thresholdDbfs} dBFS; pauses of ${preset.minSilenceMs} ms or more shortened to ${preset.retainedPauseMs} ms; padding ${preset.paddingMs} ms; fade ${preset.fadeMs} ms`,
      `      ${preset.description}`,
    );
  }
  lines.push('', 'Detection modes (--mode):');
  for (const mode of info.modes) {
    lines.push(
      `  ${mode.id}${mode.id === info.defaults.mode ? ' (default)' : ''}: ${mode.name}`,
      `      ${forCommandLine(mode.how)}`,
      `      Use when: ${forCommandLine(mode.useWhen)}`,
      `      Avoid when: ${forCommandLine(mode.avoidWhen)}`,
      `      Speed: ${mode.speed}`,
    );
  }
  lines.push('', 'Operations (--operation):');
  for (const operation of info.operations) lines.push(`  ${operation.id}${operation.id === info.defaults.operation ? ' (default)' : ''}: ${forCommandLine(operation.description)}`);
  lines.push('', 'Allowed ranges:');
  const flags: [keyof typeof info.limits, string][] = [
    ['thresholdDbfs', '--threshold'],
    ['minSilenceMs', '--min-silence'],
    ['retainedPauseMs', '--keep-pause'],
    ['paddingMs', '--padding'],
    ['fadeMs', '--fade'],
    ['vadSensitivity', '--vad-sensitivity'],
  ];
  for (const [key, flag] of flags) {
    const limit = info.limits[key];
    lines.push(
      `  ${flag.padEnd(18)} ${limit.min} to ${limit.max}${limit.unit && !limit.unit.startsWith('ratio') ? ` ${limit.unit}` : ''}${limit.unit.startsWith('ratio') ? ' (higher keeps more soft speech)' : ''}`,
    );
  }
  lines.push(
    '',
    `A result is flagged "worth a look" when more than ${Math.round(REVIEW_REMOVED_RATIO * 100)}% of the recording would be removed or, in mode auto-noise-floor, the noise floor estimate is uncertain.`,
    `Check those cuts on a waveform, with A/B listening, at ${WEBSITE} (it runs locally in the browser).`,
    '',
    `Not for: ${info.notThisTool.join('; ')}.`,
  );
  return `${lines.join('\n')}\n`;
}
