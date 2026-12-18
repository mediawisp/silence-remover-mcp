import { complementRanges, normalizeRanges, subtractRanges, totalLength, unionRanges } from './ranges';
import { EDL_SCHEMA_VERSION, type DetectionConfig, type EditDecisionList, type FrameRange, type Segment } from './types';

/**
 * Edit state = automatic suggestions + manual overrides, kept SEPARATE (PRD 5.1). The final list of
 * removed ranges is always derived:  remove = (auto UNION manual) MINUS protected.
 * Protection therefore beats automatic deletion. Explicit manual actions are "latest wins": adding a
 * manual removal trims overlapping protections and adding a protection trims overlapping manual
 * removals, so manual removals and protections never overlap each other.
 */
export interface EditState {
  sampleRate: number;
  frames: number;
  channels: number;
  autoCuts: Segment[];
  manualRemovals: Segment[];
  protections: Segment[];
  /** Increases with every change; it is the EDL revision used to discard stale work. */
  edits: number;
  /** Token of the detection request the editor is waiting for. */
  pendingToken: number;
  appliedToken: number;
  nextId: number;
}

export function createEditState(init: { sampleRate: number; frames: number; channels: number }): EditState {
  return { ...init, autoCuts: [], manualRemovals: [], protections: [], edits: 0, pendingToken: 0, appliedToken: 0, nextId: 1 };
}

const touch = (s: EditState, patch: Partial<EditState>): EditState => ({ ...s, ...patch, edits: s.edits + 1 });
const asRange = (s: Segment): FrameRange => ({ start: s.startFrame, end: s.endFrame });
const toSegment = (r: FrameRange, base: Omit<Segment, 'startFrame' | 'endFrame'>): Segment => ({ ...base, startFrame: r.start, endFrame: r.end });

function clipRange(state: EditState, range: FrameRange): FrameRange | null {
  const [r] = normalizeRanges([range], 0, state.frames);
  return r ?? null;
}

/** Mark that a (re)detection was requested. Results carrying an older token are ignored. */
export function requestDetection(state: EditState): { state: EditState; token: number } {
  const token = state.pendingToken + 1;
  return { state: { ...state, pendingToken: token }, token };
}

export interface ApplyDetectionResult {
  state: EditState;
  applied: boolean;
  /** Suggestions that overlap a protected range (they stay partially or fully kept). */
  conflicts: number;
}

/** Install automatic suggestions unless the result is stale. Manual removals and protections are kept. */
export function applyDetection(state: EditState, token: number, cuts: readonly Segment[]): ApplyDetectionResult {
  if (token !== state.pendingToken) return { state, applied: false, conflicts: 0 };
  const autoCuts: Segment[] = [];
  for (const cut of cuts) {
    const r = clipRange(state, asRange(cut));
    if (r) autoCuts.push(toSegment(r, { id: cut.id, kind: cut.kind, origin: 'auto', confidence: cut.confidence, reason: cut.reason }));
  }
  const protectedRanges = normalizeRanges(state.protections.map(asRange));
  let conflicts = 0;
  for (const cut of autoCuts) {
    const remaining = totalLength(subtractRanges([asRange(cut)], protectedRanges));
    if (remaining < cut.endFrame - cut.startFrame) conflicts++;
  }
  return { state: touch(state, { autoCuts, appliedToken: token }), applied: true, conflicts };
}

/** Remove frames covered by `range` from a list of manual segments, keeping the leftovers. */
function trimSegments(list: readonly Segment[], range: FrameRange, nextId: () => string): Segment[] {
  const out: Segment[] = [];
  for (const seg of list) {
    const left = subtractRanges([asRange(seg)], [range]);
    if (left.length === 1 && left[0]!.start === seg.startFrame && left[0]!.end === seg.endFrame) {
      out.push(seg);
      continue;
    }
    for (const piece of left) out.push(toSegment(piece, { ...seg, id: nextId() }));
  }
  return out;
}

function idFactory(state: EditState): { next: () => string; used: () => number } {
  let n = state.nextId;
  return { next: () => `s${n++}`, used: () => n };
}

export function addManualRemoval(state: EditState, range: FrameRange): EditState {
  const r = clipRange(state, range);
  if (!r) return state;
  const ids = idFactory(state);
  const protections = trimSegments(state.protections, r, ids.next);
  const seg: Segment = toSegment(r, { id: ids.next(), kind: 'manual', origin: 'manual', reason: 'manual-remove' });
  const manualRemovals = mergeManual([...state.manualRemovals, seg], ids.next);
  return touch(state, { protections, manualRemovals, nextId: ids.used() });
}

export function addProtection(state: EditState, range: FrameRange, reason: 'manual-protect' | 'restored-cut' = 'manual-protect'): EditState {
  const r = clipRange(state, range);
  if (!r) return state;
  const ids = idFactory(state);
  const manualRemovals = trimSegments(state.manualRemovals, r, ids.next);
  const seg: Segment = toSegment(r, { id: ids.next(), kind: 'protected', origin: 'manual', reason });
  const protections = [...state.protections, seg].sort((a, b) => a.startFrame - b.startFrame);
  return touch(state, { manualRemovals, protections, nextId: ids.used() });
}

function mergeManual(list: Segment[], nextId: () => string): Segment[] {
  const merged = normalizeRanges(list.map(asRange));
  return merged.map((r) => {
    const original = list.find((s) => s.startFrame === r.start && s.endFrame === r.end);
    return original ?? toSegment(r, { id: nextId(), kind: 'manual', origin: 'manual', reason: 'manual-remove' });
  });
}

/** Delete a manual removal or protection (the "undo this manual decision" button). */
export function removeManualSegment(state: EditState, id: string): EditState {
  const manualRemovals = state.manualRemovals.filter((s) => s.id !== id);
  const protections = state.protections.filter((s) => s.id !== id);
  if (manualRemovals.length === state.manualRemovals.length && protections.length === state.protections.length) return state;
  return touch(state, { manualRemovals, protections });
}

/**
 * Keep/remove toggle of an automatic suggestion. "Keep" is recorded as a restore-protection covering
 * the suggestion, which survives re-detection like any other manual protection.
 */
export function toggleAutoCut(state: EditState, id: string): EditState {
  const cut = state.autoCuts.find((c) => c.id === id);
  if (!cut) return state;
  const existing = state.protections.find((p) => p.reason === 'restored-cut' && p.startFrame <= cut.startFrame && p.endFrame >= cut.endFrame);
  if (existing) {
    const ids = idFactory(state);
    const protections = trimSegments(state.protections, asRange(cut), ids.next);
    return touch(state, { protections, nextId: ids.used() });
  }
  return addProtection(state, asRange(cut), 'restored-cut');
}

/** True when the suggestion is currently kept by the user (restored). */
export function isCutRestored(state: EditState, cut: Segment): boolean {
  const left = subtractRanges([asRange(cut)], state.protections.map(asRange));
  return left.length === 0;
}

/** Keep everything the automatic pass suggested removing. */
export function restoreAllCuts(state: EditState): EditState {
  let next = state;
  for (const cut of state.autoCuts) next = addProtection(next, asRange(cut), 'restored-cut');
  return next;
}

/** Accept every suggestion again: drops all restore-protections (user protections stay). */
export function acceptAllCuts(state: EditState): EditState {
  const protections = state.protections.filter((p) => p.reason !== 'restored-cut');
  if (protections.length === state.protections.length) return state;
  return touch(state, { protections });
}

/** Change the boundaries of a suggestion. It becomes a manual removal and the freed part is restored. */
export function adjustAutoCut(state: EditState, id: string, range: FrameRange): EditState {
  const cut = state.autoCuts.find((c) => c.id === id);
  const target = clipRange(state, range);
  if (!cut || !target) return state;
  const freed = subtractRanges([asRange(cut)], [target]);
  let next: EditState = touch(state, { autoCuts: state.autoCuts.filter((c) => c.id !== id) });
  for (const piece of freed) next = addProtection(next, piece, 'restored-cut');
  return addManualRemoval(next, target);
}

/** Split a suggestion or manual removal at `frame` into two independent segments. */
export function splitSegment(state: EditState, id: string, frame: number): EditState {
  const at = Math.round(frame);
  const split = (list: Segment[], mk: (r: FrameRange, base: Segment) => Segment): Segment[] | null => {
    const idx = list.findIndex((s) => s.id === id);
    if (idx < 0) return null;
    const seg = list[idx]!;
    if (at <= seg.startFrame || at >= seg.endFrame) return null;
    const copy = [...list];
    copy.splice(idx, 1, mk({ start: seg.startFrame, end: at }, seg), mk({ start: at, end: seg.endFrame }, seg));
    return copy;
  };
  const ids = idFactory(state);
  const auto = split(state.autoCuts, (r, base) => ({ ...base, startFrame: r.start, endFrame: r.end, id: `a-${r.start}-${r.end}` }));
  if (auto) return touch(state, { autoCuts: auto });
  const manual = split(state.manualRemovals, (r, base) => ({ ...base, startFrame: r.start, endFrame: r.end, id: ids.next() }));
  if (manual) return touch(state, { manualRemovals: manual, nextId: ids.used() });
  const prot = split(state.protections, (r, base) => ({ ...base, startFrame: r.start, endFrame: r.end, id: ids.next() }));
  if (prot) return touch(state, { protections: prot, nextId: ids.used() });
  return state;
}

/** Merge several suggestions or manual removals into one manual removal covering their whole span. */
export function mergeSegments(state: EditState, ids: readonly string[]): EditState {
  const all = [...state.autoCuts, ...state.manualRemovals].filter((s) => ids.includes(s.id));
  if (all.length < 2) return state;
  const start = Math.min(...all.map((s) => s.startFrame));
  const end = Math.max(...all.map((s) => s.endFrame));
  const autoCuts = state.autoCuts.filter((s) => !ids.includes(s.id));
  const manualRemovals = state.manualRemovals.filter((s) => !ids.includes(s.id));
  return addManualRemoval(touch(state, { autoCuts, manualRemovals }), { start, end });
}

/** Remove every manual removal and protection (keeps automatic suggestions). */
export function clearManualEdits(state: EditState): EditState {
  if (!state.manualRemovals.length && !state.protections.length) return state;
  return touch(state, { manualRemovals: [], protections: [] });
}

/* ---------------------------------------------------------------------------------------------- */
/* Derived views                                                                                   */
/* ---------------------------------------------------------------------------------------------- */

export function resolveRemoveRanges(state: EditState): FrameRange[] {
  const wanted = unionRanges(state.autoCuts.map(asRange), state.manualRemovals.map(asRange), 0, state.frames);
  return subtractRanges(wanted, state.protections.map(asRange));
}

export function resolveKeepRanges(state: EditState): FrameRange[] {
  return complementRanges(resolveRemoveRanges(state), state.frames);
}

export interface EditStats {
  originalFrames: number;
  resultFrames: number;
  removedFrames: number;
  cutCount: number;
  /** Removed share of the original, 0..1. */
  removedRatio: number;
}

export function computeStats(state: EditState): EditStats {
  const remove = resolveRemoveRanges(state);
  const removedFrames = totalLength(remove);
  return {
    originalFrames: state.frames,
    resultFrames: state.frames - removedFrames,
    removedFrames,
    cutCount: remove.length,
    removedRatio: state.frames > 0 ? removedFrames / state.frames : 0,
  };
}

export function buildEdl(state: EditState, config: DetectionConfig): EditDecisionList {
  return {
    schemaVersion: EDL_SCHEMA_VERSION,
    sampleRate: state.sampleRate,
    frames: state.frames,
    channels: state.channels,
    config,
    removeRanges: resolveRemoveRanges(state),
    protectedRanges: normalizeRanges(state.protections.map(asRange), 0, state.frames),
    revision: state.edits,
  };
}
