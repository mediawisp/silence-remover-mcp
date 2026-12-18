import { TimeMap } from './timemap';
import { ALGORITHM_VERSION, EDL_SCHEMA_VERSION, type EditDecisionList, type FrameRange } from './types';

const sec = (frames: number, sampleRate: number) => Math.round((frames / sampleRate) * 1e6) / 1e6;

function rangeRow(r: FrameRange, sampleRate: number) {
  return {
    startFrame: r.start,
    endFrame: r.end,
    startSeconds: sec(r.start, sampleRate),
    endSeconds: sec(r.end, sampleRate),
    durationSeconds: sec(r.end - r.start, sampleRate),
  };
}

export interface EdlExportOptions {
  /** The file name is NOT written unless the caller passes it explicitly (privacy by default). */
  includeFileName?: string;
}

/** Self-describing JSON: time base, algorithm version, configuration, ranges and totals. */
export function edlToJson(edl: EditDecisionList, options: EdlExportOptions = {}): string {
  const map = TimeMap.fromRemoved(edl.frames, edl.removeRanges);
  const removedFrames = edl.frames - map.resultFrames;
  const doc = {
    schemaVersion: EDL_SCHEMA_VERSION,
    algorithmVersion: ALGORITHM_VERSION,
    generatedBy: 'silence-remover',
    ...(options.includeFileName ? { sourceFileName: options.includeFileName } : {}),
    timebase: {
      sampleRate: edl.sampleRate,
      unit: 'sample frames',
      ranges: 'half-open [startFrame, endFrame)',
    },
    source: { frames: edl.frames, channels: edl.channels, durationSeconds: sec(edl.frames, edl.sampleRate) },
    config: edl.config,
    removeRanges: edl.removeRanges.map((r) => rangeRow(r, edl.sampleRate)),
    protectedRanges: edl.protectedRanges.map((r) => rangeRow(r, edl.sampleRate)),
    result: {
      frames: map.resultFrames,
      durationSeconds: sec(map.resultFrames, edl.sampleRate),
      removedFrames,
      removedSeconds: sec(removedFrames, edl.sampleRate),
      cutCount: edl.removeRanges.length,
    },
    revision: edl.revision,
  };
  return JSON.stringify(doc, null, 2);
}

/** One row per removed range; numbers only, so no CSV quoting or formula-injection concerns. */
export function edlToCsv(edl: EditDecisionList): string {
  const header = 'index,start_frame,end_frame,start_seconds,end_seconds,duration_seconds,sample_rate';
  const rows = edl.removeRanges.map((r, i) => {
    const row = rangeRow(r, edl.sampleRate);
    return [i + 1, row.startFrame, row.endFrame, row.startSeconds, row.endSeconds, row.durationSeconds, edl.sampleRate].join(',');
  });
  return [header, ...rows].join('\n') + '\n';
}
