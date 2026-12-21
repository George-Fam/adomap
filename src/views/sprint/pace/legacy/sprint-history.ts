import { isAppError } from '../../../../api/client';
import type { HistoryRequest } from '../../../../api/generated/HistoryRequest';
import type { HistorySnapshot } from '../../../../api/generated/HistorySnapshot';
import { noHistoryNote } from '../../../../domain/pace/noHistory';
import { h } from '../../../shared/dom';
import type { PaceContext } from '../types';

/** What the burndown and the cumulative flow draw: the history to plot, and the line to show above or instead. */
export type SprintHistory =
  | { error: string; snapshots: null }
  | { snapshots: readonly HistorySnapshot[]; note: string | null }
  | { snapshots: null; note: string };

/**
 * The sprint's history for the two charts (asked once for both): its answer, with the "No history
 * before <day>." note when the history starts partway (`noHistoryNote`), then drawn from there; the
 * note alone when it starts at the last instant.
 */
export async function loadSprintHistory(
  ctx: PaceContext,
  plan: { request: HistoryRequest; nowMs: number },
): Promise<SprintHistory> {
  const res = await ctx.history(plan.request);
  if (isAppError(res)) return { error: `Could not load the history: ${res.message}`, snapshots: null };
  const none = await noHistoryNote(ctx.history, plan.request, res, plan.nowMs);
  if (!none) return { snapshots: res.snapshots, note: null };
  return none.snapshots ? { snapshots: none.snapshots, note: none.note } : { snapshots: null, note: none.note };
}

/** The line for a history that is not drawn whole: the load error, or the note. */
export function historyLine(history: SprintHistory): HTMLElement | null {
  if ('error' in history) {
    return h('p', { class: 'burndown-state sprint-muted', role: 'status' }, history.error);
  }
  return history.note ? h('p', { class: 'sprint-muted pace-note' }, history.note) : null;
}
