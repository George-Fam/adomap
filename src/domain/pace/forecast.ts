/**
 * The full burndown and forecast's numbers (Pace panel): the remaining points of the backlog at
 * each sprint start and now, from the history, and a Monte Carlo forecast over past velocities.
 */
import type { HistoryItem } from '../../api/generated/HistoryItem';
import type { StateCategory } from '../../api/generated/StateCategory';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import { columnEnd, columnStart, currentIndex, time } from '../sprints';
import { velocities, type Velocity } from '../sprintReview';
import { countsIn, type PaceInput } from './input';
import { futureSprints, simulate, type FutureSprint, type Simulation } from './monteCarlo';
import { formatNumber } from './stats';
import { MONTHS } from './burndown';
import { sprintSummaries } from './velocity';

/** How many finished sprints the burndown goes back, and the forecast draws from. */
const LAST = 8;
/** Fewer finished sprints than this: no chart, a note. */
export const MIN_SPRINTS = 3;
export const RUNS = 2000;
/** Any fixed seed: the same data gives the same forecast, in screenshots and tests. */
export const SEED = 98;
/** A run stops after this many sprints. */
const MAX_SPRINTS = 100;

/** A point of the burndown: a sprint start (or the end of the last one), or now. */
export interface Boundary {
  label: string;
  at: number;
  /** Canonical instant, as the history answer names it. */
  instant: string;
  /** The sprint this boundary opens (an index into the columns), if any. */
  sprint: number | null;
}

export interface ForecastPlan {
  boundaries: Boundary[];
  /** Finished sprints' velocities, last `LAST`, in column order. */
  sample: Velocity[];
}

/** `YYYY-MM-DDTHH:MM:SSZ`, the form the history answer uses. */
function canonical(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
}

/** `5 Jun`, with the year when it is not the year of `ref`. */
export function day(ms: number, ref: number): string {
  const d = new Date(ms);
  const y = d.getFullYear() === new Date(ref).getFullYear() ? '' : ` ${d.getFullYear()}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()] ?? ''}${y}`;
}

/** The last day of a sprint whose first instant after it is `end`. */
export function lastDay(end: number): number {
  const d = new Date(end);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1).getTime();
}

/** Velocities of the finished sprints and the instants to fetch, from the Sprint view's model. */
export function forecastPlan(input: PaceInput): ForecastPlan {
  const { model, asOf } = input;
  // The cards the Sprint view's filters show, as the velocity chart counts them.
  const perSprint = sprintSummaries(input);
  const sample = velocities(model.columns, perSprint, asOf, input.sprint, true)
    .filter((v) => columnStart(model.columns[v.index] ?? { start: null }) !== null)
    .slice(-LAST);
  const now = time(asOf) ?? Date.now();
  const boundaries: Boundary[] = [];
  const add = (label: string, at: number | null, sprint: number | null): void => {
    const prev = boundaries.at(-1);
    if (at === null || at > now || (prev && at <= prev.at)) return;
    boundaries.push({ label, at, instant: canonical(at), sprint });
  };
  for (const v of sample) add(`Start of ${v.name}`, columnStart(model.columns[v.index] ?? { start: null }), v.index);
  const cur = currentIndex(model.columns, asOf);
  const curCol = model.columns[cur];
  const last = sample.at(-1);
  if (curCol) add(`Start of ${curCol.name}`, columnStart(curCol), cur);
  else if (last) add(`End of ${last.name}`, columnEnd(model.columns[last.index] ?? { finish: null }), null);
  // "Now" only when it is not the boundary just added (a few minutes after a sprint start).
  const prev = boundaries.at(-1);
  if (!prev || now - prev.at > 3_600_000)
    boundaries.push({ label: 'Now', at: now, instant: canonical(now), sprint: null });
  return { boundaries, sample };
}

/** Why there is no forecast before any history is loaded, or null. */
export function forecastPrecheck(input: PaceInput, plan: ForecastPlan): string | null {
  if (!input.usePoints) return 'The full burndown needs story points; this profile has no points field.';
  const n = plan.sample.length;
  if (n < MIN_SPRINTS) {
    return `The full burndown and forecast need ${MIN_SPRINTS} finished sprints with dates; there ${n === 1 ? 'is' : 'are'} ${n}.`;
  }
  return null;
}

export interface Forecast {
  points: { b: Boundary; remaining: number }[];
  sim: Simulation | null;
  future: FutureSprint[];
  lengthDays: number;
  sample: Velocity[];
  /** From the history answer, shown under the sentence. */
  warnings: string[];
  /** Whether the Sprint view's filters hide cards: the numbers are theirs. */
  filtered: boolean;
  /** Set when the forecast is for one work item's descendants, not the whole backlog. */
  item?: ItemScope;
  /** Edge cases and caveats of an item's forecast, in reading order. Empty for the whole backlog. */
  notes: string[];
}

/** The work item an item forecast is about. */
export interface ItemScope {
  id: number;
  /** `Epic #48 Self-service onboarding`: type, id and title. */
  label: string;
  /** Its state now, and the category of it: a done item is not forecast. */
  state: string;
  category: StateCategory;
}

/** The ids of `id` and everything below it in `items`, by their `parent` (cycle-safe). */
export function subtree(items: readonly HistoryItem[], id: number): Set<number> {
  const kids = new Map<number, number[]>();
  for (const it of items) {
    if (it.parent === null) continue;
    const list = kids.get(it.parent);
    if (list) list.push(it.id);
    else kids.set(it.parent, [it.id]);
  }
  const seen = new Set<number>([id]);
  const todo = [id];
  for (let next = todo.pop(); next !== undefined; next = todo.pop()) {
    for (const k of kids.get(next) ?? []) {
      if (seen.has(k)) continue;
      seen.add(k);
      todo.push(k);
    }
  }
  return seen;
}

/** Whether the Sprint view's filters hide any card of the workspace. */
function isFiltered(input: PaceInput): boolean {
  return input.model.groups.some((g) => g.cells.some((cell) => cell.some((it) => !input.visible(it.id))));
}

/**
 * Remaining points at each boundary: open (not completed, not removed) items at the card level,
 * those the Sprint view's filters show.
 */
function remainingAt(
  input: PaceInput,
  result: HistoryResult,
  boundaries: Boundary[],
  item?: ItemScope,
): Forecast['points'] | null {
  const counts = countsIn(input);
  const byInstant = new Map(result.snapshots.map((snap) => [snap.instant, snap]));
  let pointed = false;
  const out: Forecast['points'] = [];
  for (const b of boundaries) {
    const snap = byInstant.get(b.instant);
    if (!snap) continue;
    let remaining = 0;
    // One item: only it and what is below it at that instant (as the structure was then).
    const scope = item ? subtree(snap.items, item.id) : null;
    for (const it of snap.items) {
      if (scope && !scope.has(it.id)) continue;
      if (it.points === null || !counts(it)) continue;
      pointed = true;
      if (it.state_category !== 'completed' && it.state_category !== 'removed') remaining += it.points;
    }
    out.push({ b, remaining });
  }
  return pointed ? out : null;
}

/**
 * The note when the backlog has no past history (a new project): every boundary before the last one
 * answered holds no item, and the last one does. The burndown would rise from 0 to the current total.
 */
function noPastHistory(result: HistoryResult, boundaries: Boundary[]): string | null {
  const byInstant = new Map(result.snapshots.map((snap) => [snap.instant, snap]));
  const reached = boundaries.flatMap((b) => {
    const snap = byInstant.get(b.instant);
    return snap ? [{ b, empty: snap.items.length === 0 }] : [];
  });
  const last = reached.at(-1);
  if (!last || last.empty || reached.length < 2 || !reached.slice(0, -1).every((r) => r.empty)) return null;
  return `No history before ${day(last.b.at, last.b.at)}: the forecast needs past sprints.`;
}

/** The burndown and the forecast from the history answer to `plan`'s boundaries, or why there is none. */
export function forecastFrom(input: PaceInput, plan: ForecastPlan, result: HistoryResult): Forecast | { note: string } {
  const missing = noPastHistory(result, plan.boundaries);
  if (missing) return { note: missing };
  const points = remainingAt(input, result, plan.boundaries);
  if (!points || points.length < 2) return { note: 'No story points in the backlog history.' };
  return simulated(input, plan, result, points);
}

function simulated(
  input: PaceInput,
  plan: ForecastPlan,
  result: HistoryResult,
  points: Forecast['points'],
  item?: ItemScope,
): Forecast {
  const { sprints, firstFraction, lengthDays } = futureSprints(input.model.columns, input.asOf, MAX_SPRINTS);
  const left = points.at(-1)?.remaining ?? 0;
  const sim =
    left > 0
      ? simulate(
          left,
          plan.sample.map((v) => v.value),
          { runs: RUNS, seed: SEED, maxSprints: MAX_SPRINTS, firstFraction },
        )
      : null;
  return {
    points,
    sim,
    future: sprints,
    lengthDays,
    sample: plan.sample,
    warnings: result.warnings,
    filtered: isFiltered(input),
    ...(item ? { item } : {}),
    notes: [],
  };
}

/** What a velocity attributed to one item means; always the first note of an item forecast. */
export const ATTRIBUTION_NOTE =
  "Assumes the team's whole velocity goes to this item. Other work in the same sprints competes for it, " +
  'so read the dates as the earliest realistic ones.';

/**
 * The forecast of one work item (an epic, a feature): the same simulation over the same velocities,
 * for the open (not completed, not removed) card-level items with points among its descendants (or the
 * item itself when it is a card). Velocity is the team's whole velocity, not the item's share: the simple
 * default, and a best case (see `ATTRIBUTION_NOTE`). The remaining points at the past boundaries
 * (the item's own burndown) come from the same history snapshots, by their parent links then.
 *
 * Edge cases come back in `notes`: the item is done, or so little is left that it is done within the
 * first sprint. A `{ note }` when there is no answer at all: no past history (`noPastHistory`), or no
 * points were ever under it. The history items carry no team, so an item spanning several teams is
 * not detected: the velocity is the selected team's.
 */
export function forecastItem(
  input: PaceInput,
  plan: ForecastPlan,
  result: HistoryResult,
  item: ItemScope,
): Forecast | { note: string } {
  // As the backlog forecast: without past history the item's burndown would rise from 0.
  const missing = noPastHistory(result, plan.boundaries);
  if (missing) return { note: missing };
  const points = remainingAt(input, result, plan.boundaries, item);
  if (!points || points.length < 2) {
    return { note: `No story points under ${item.label}: nothing to forecast. Estimate its cards first.` };
  }
  const d = simulated(input, plan, result, points, item);
  d.notes.push(ATTRIBUTION_NOTE);
  if (item.category === 'completed' || item.category === 'removed') {
    const left = forecastNow(d).left;
    const what = item.category === 'removed' ? 'removed' : 'done';
    d.notes.push(
      `${item.label} is already ${what} (${item.state}).` +
        (left > 0 ? ` ${formatNumber(left)} pts under it are still open; no forecast is made.` : ''),
    );
    d.sim = null;
  } else if (d.sim && d.sim.done85 === 1) {
    d.notes.push(`Little is left: it is likely done within ${d.future[0]?.name ?? 'the next sprint'}.`);
  }
  return d;
}

/** The as-of time of the forecast and what is left then. */
export function forecastNow(d: Forecast): { now: number; left: number } {
  const p = d.points.at(-1);
  return { now: p?.b.at ?? 0, left: p?.remaining ?? 0 };
}

/** The first instant after forecast sprint `k` (1 is the first); `now` for 0. */
export function forecastEnd(d: Forecast, k: number): number {
  const { now } = forecastNow(d);
  return k === 0 ? now : (d.future[k - 1]?.end ?? now);
}

/** "Sprint 9 (ends 5 Jun)" for forecast sprint `k`. */
export function forecastOutcome(d: Forecast, k: number | null): string {
  if (k === null) return 'not within 100 sprints';
  const f = d.future[k - 1];
  return f ? `${f.name} (ends ${day(lastDay(f.end), forecastNow(d).now)})` : '';
}

/** The one-line answer under the chart. */
export function forecastSentence(d: Forecast): string {
  const text = wholeSentence(d);
  if (!d.item) return text;
  const { left } = forecastNow(d);
  if (d.notes.some((n) => n.includes(' is already '))) {
    return `${d.item.label}: already done${left > 0 ? `, with ${formatNumber(left)} pts still open under it` : ''}.`;
  }
  if (left <= 0) return `${d.item.label}: nothing left, every story point under it is done.`;
  return `${d.item.label}: ${text}`;
}

function wholeSentence(d: Forecast): string {
  const { sim, sample } = d;
  const { left } = forecastNow(d);
  const fmt = formatNumber;
  const horizon = sim ? sim.bands.length - 1 : 0;
  const extrapolated = d.future.slice(0, horizon).find((f) => f.extrapolated);
  const scope = d.filtered ? ' with the current filters' : '';
  if (left <= 0) {
    return d.filtered
      ? 'Nothing left with the current filters: every story point shown is done.'
      : 'Nothing left: every story point of the backlog is done.';
  }
  if (!sim) return `No forecast: no points were done in the last ${sample.length} finished sprints${scope}.`;
  let sentence =
    `${fmt(left)} pts left${scope}. At the pace of the last ${sim.sample} sprints (${sim.runs.toLocaleString('en')} simulated runs): ` +
    `50% likely done by ${forecastOutcome(d, sim.done50)}, 85% likely by ${forecastOutcome(d, sim.done85)}.`;
  if (extrapolated) sentence += ` From ${extrapolated.name} on, dates assume the usual ${d.lengthDays}-day sprint.`;
  return sentence;
}
