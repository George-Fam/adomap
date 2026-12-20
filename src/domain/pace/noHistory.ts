/**
 * The sprint burndown's and cumulative flow's "no history" note (#159). Both rise from 0 when the
 * sprint's first instants hold no item and a later one does. That is a sprint planned late, or a
 * project with no history before that instant (a new one, or one imported then): the whole backlog
 * tells them apart. No DOM.
 */
import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import { isAppError } from '../../api/client';
import { day } from './forecast';
import type { HistoryLoad } from './share';

/**
 * The instants of `request` (a sprint's) that `result` answered with no item before the first one
 * that holds items (`since`), in order. Null when the first instant answered holds items, or none
 * does.
 */
export function emptyBefore(request: HistoryRequest, result: HistoryResult): { empty: string[]; since: string } | null {
  const byInstant = new Map(result.snapshots.map((snap) => [snap.instant, snap]));
  const empty: string[] = [];
  for (const instant of request.instants) {
    const snap = byInstant.get(instant);
    if (!snap || empty.includes(instant)) continue;
    if (snap.items.length > 0) return empty.length > 0 ? { empty, since: instant } : null;
    empty.push(instant);
  }
  return null;
}

/** Whether `load` answered every instant of `instants` for the whole backlog, each with no item. */
async function backlogEmpty(load: HistoryLoad, instants: string[]): Promise<boolean> {
  const answer = await load({ instants, iteration: null });
  if (isAppError(answer)) return false;
  const byInstant = new Map(answer.snapshots.map((snap) => [snap.instant, snap]));
  return instants.every((i) => byInstant.get(i)?.items.length === 0);
}

/** The note of a sprint whose history starts partway, and what of its answer is drawn. */
export interface NoHistory {
  /** "No history before <day>.", shown above the chart (or alone when `snapshots` is null). */
  note: string;
  /** The answer without the instants before the first one with items, to draw from there; null: nothing to draw. */
  snapshots: HistorySnapshot[] | null;
}

/**
 * The no-history note when the sprint's answer (`result` to `request`) rises from 0 and the whole
 * backlog held no item either at any of the sprint's empty instants before the rise; null when the
 * chart is drawn whole: the backlog had items (the sprint was planned late), or its answer failed or
 * lacks one of them. `snapshots` is the answer from the first instant with items, for the partial
 * chart; null when that instant is the last one asked (a project with no history before now: the
 * note alone). The last empty instant is asked first, alone: a backlog with items there ends it in
 * one request. `load` is the panel's shared history (`shareHistory`), so the two charts ask once.
 * `nowMs`: the view's as-of time, for the day's year.
 */
export async function noHistoryNote(
  load: HistoryLoad,
  request: HistoryRequest,
  result: HistoryResult,
  nowMs: number,
): Promise<NoHistory | null> {
  const gap = emptyBefore(request, result);
  if (!gap) return null;
  const last = gap.empty.slice(-1);
  const rest = gap.empty.slice(0, -1);
  if (!(await backlogEmpty(load, last))) return null;
  if (rest.length > 0 && !(await backlogEmpty(load, rest))) return null;
  const note = `No history before ${day(Date.parse(gap.since), nowMs)}.`;
  const partial = request.instants.at(-1) !== gap.since;
  return { note, snapshots: partial ? result.snapshots.filter((x) => !gap.empty.includes(x.instant)) : null };
}
