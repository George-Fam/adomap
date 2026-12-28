import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { burndownDays, burndownPlan, burndownSeries } from '../pace/burndown';
import { criticalPath } from '../pace/criticalPath';
import { countsIn, type PaceInput } from '../pace/input';
import { countedInput, otherLevel } from '../pace/points';
import { inUnit, unitOf, type BurndownUnit } from '../pace/unit';
import { sprintStart, usualFrom, usualPlan, type UsualStatus } from '../pace/usual';

export type HistoryLoader = (request: HistoryRequest) => Promise<readonly HistorySnapshot[] | null>;

export type SprintPace =
  | { kind: 'verdict'; sprint: string; status: UsualStatus; unit: BurndownUnit; level: string | null; sprints: number }
  | { kind: 'none'; sprint: string | null; note: string };

// The verdict of the critical path chart in Sprint. False too when that chart cannot tell.
export function criticalPathLate(cards: PaceInput): boolean {
  const path = criticalPath(cards);
  return 'verdict' in path && path.verdict === 'late';
}

export async function sprintPace(
  cards: PaceInput,
  all: Iterable<WorkItem>,
  history: HistoryLoader,
  workingOnly: boolean,
  chosen?: BurndownUnit,
): Promise<SprintPace> {
  const items = [...all];
  const input = countedInput(cards, items);
  const unit = chosen ?? unitOf(input);
  const sprint = input.model.columns[input.sprint]?.name ?? null;
  const none = (note: string): SprintPace => ({ kind: 'none', sprint, note });
  const plan = burndownPlan(input, unit);
  if ('note' in plan) return none(plan.note);
  const sources = usualPlan(input, unit);
  const load = (r: HistoryRequest) =>
    history(r)
      .then((s) => s && inUnit(s, unit))
      .catch(() => null);
  const [snaps, past] = await Promise.all([load(plan.request), Promise.all(sources.map((s) => load(s.plan.request)))]);
  if (!snaps) return none('Could not load sprint history. Refresh to try again.');
  const days = burndownDays(input.calendar, plan.bounds, workingOnly);
  const counts = countsIn(input);
  const points = burndownSeries(plan, snaps, input.profile, counts, days);
  const usual = usualFrom(input, sources, past, points, days.only, sprintStart(plan, snaps, input.profile, counts));
  if ('note' in usual) return none(usual.note);
  if (!usual.status)
    return none(
      usual.start > 0
        ? 'Too early in the sprint to compare.'
        : `Nothing to compare: the sprint started without ${unit === 'points' ? 'any points' : 'any items'}.`,
    );
  return {
    kind: 'verdict',
    sprint: sprint ?? '',
    status: usual.status,
    unit,
    level: otherLevel(cards),
    sprints: usual.curves.length,
  };
}
