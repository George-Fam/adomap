/**
 * The Overview's sprint pace card (#136): how the selected sprint compares with the usual sprint,
 * the verdict of the burndown's status line (`usualStatus`), composed the way the burndown chart and
 * the MCP server compose it. No DOM.
 */
import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { burndownDays, burndownPlan, burndownSeries } from '../pace/burndown';
import { countsIn, type PaceInput } from '../pace/input';
import { pointedInput, pointsLevel } from '../pace/points';
import { sprintStart, usualFrom, usualPlan, type UsualPace, type UsualStatus } from '../pace/usual';

/** The card's big figure for each verdict. */
export const PACE_WORD: Record<UsualPace, string> = { behind: 'Behind', on: 'On pace', ahead: 'Ahead' };

/** The history snapshots of a request, or null when it failed. */
export type HistoryLoader = (request: HistoryRequest) => Promise<readonly HistorySnapshot[] | null>;

export type SprintPace =
  /** `sprint`: the sprint's name. */
  | { kind: 'verdict'; sprint: string; status: UsualStatus }
  /** No verdict, and why (the burndown's or the usual sprint's own note). */
  | { kind: 'none'; sprint: string | null; note: string };

/**
 * The pace verdict of `input.sprint`: its burndown against the usual sprint, in all days or, with
 * `workingOnly`, working days only (where the team's calendar makes a difference). `items`: every
 * fetched item, to tell when the story points are on another level than the cards. Never rejects.
 */
export async function sprintPace(
  cards: PaceInput,
  all: Iterable<WorkItem>,
  history: HistoryLoader,
  workingOnly: boolean,
): Promise<SprintPace> {
  const items = [...all];
  // Points below the cards (Stories under Features): the pace counts them.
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
  if (!snaps) return none('Could not load the sprint history.');
  const days = burndownDays(input.calendar, plan.bounds, workingOnly);
  const counts = countsIn(input);
  const points = burndownSeries(plan, snaps, input.profile, counts, days);
  const usual = usualFrom(input, sources, past, points, days.only, sprintStart(plan, snaps, input.profile, counts));
  if ('note' in usual) return none(usual.note);
  if (!usual.status) return none('Too early in the sprint to compare.');
  return { kind: 'verdict', sprint: sprint ?? '', status: usual.status };
}
