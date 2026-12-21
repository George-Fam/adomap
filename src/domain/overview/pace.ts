import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { burndownDays, burndownPlan, burndownSeries } from '../pace/burndown';
import { countsIn, type PaceInput } from '../pace/input';
import { pointedInput, pointsLevel } from '../pace/points';
import { sprintStart, usualFrom, usualPlan, type UsualPace, type UsualStatus } from '../pace/usual';

export const PACE_WORD: Record<UsualPace, string> = { behind: 'Behind', on: 'On pace', ahead: 'Ahead' };

export type HistoryLoader = (request: HistoryRequest) => Promise<readonly HistorySnapshot[] | null>;

export type SprintPace =
  { kind: 'verdict'; sprint: string; status: UsualStatus } | { kind: 'none'; sprint: string | null; note: string };

export async function sprintPace(
  cards: PaceInput,
  all: Iterable<WorkItem>,
  history: HistoryLoader,
  workingOnly: boolean,
): Promise<SprintPace> {
  const items = [...all];
  const input = pointedInput(cards, items);
  const sprint = input.model.columns[input.sprint]?.name ?? null;
  const none = (note: string): SprintPace => ({ kind: 'none', sprint, note });
  const plan = burndownPlan(input);
  if ('note' in plan) return none(plan.note);
  const at = pointsLevel(input.profile, input.model, items);
  if (at.kind === 'elsewhere') return none(at.note);
  const sources = usualPlan(input);
  const [snaps, past] = await Promise.all([
    history(plan.request).catch(() => null),
    Promise.all(sources.map((s) => history(s.plan.request).catch(() => null))),
  ]);
  if (!snaps) return none('Could not load sprint history. Refresh to try again.');
  const days = burndownDays(input.calendar, plan.bounds, workingOnly);
  const counts = countsIn(input);
  const points = burndownSeries(plan, snaps, input.profile, counts, days);
  const usual = usualFrom(input, sources, past, points, days.only, sprintStart(plan, snaps, input.profile, counts));
  if ('note' in usual) return none(usual.note);
  if (!usual.status) return none('Too early in the sprint to compare.');
  return { kind: 'verdict', sprint: sprint ?? '', status: usual.status };
}
