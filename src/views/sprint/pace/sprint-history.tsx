import { Spinner } from '@fluentui/react-components';
import { isAppError } from '../../../api/client';
import type { HistoryRequest } from '../../../api/generated/HistoryRequest';
import type { HistorySnapshot } from '../../../api/generated/HistorySnapshot';
import { noHistoryNote } from '../../../domain/pace/noHistory';
import type { PaceContext } from './types';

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
export function HistoryLine({ history }: { history: SprintHistory }) {
  if ('error' in history) {
    return (
      <p className="burndown-state sprint-muted" role="status">
        {history.error}
      </p>
    );
  }
  return history.note ? <p className="sprint-muted pace-note">{history.note}</p> : null;
}

/** What stands in for the chart while the history loads. */
export const Loading = () => (
  <div className="burndown-state" role="status">
    <Spinner size="tiny" label="Loading history…" />
  </div>
);
