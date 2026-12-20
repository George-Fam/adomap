/**
 * The full burndown and forecast's numbers (Pace panel): the remaining points of the backlog at
 * each sprint start and now, from the history, and a Monte Carlo forecast over past velocities.
 */
import type { HistoryItem } from '../../api/generated/HistoryItem';
import type { StateCategory } from '../../api/generated/StateCategory';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import { columnIndex } from '../mapModel';
import { columnEnd, columnStart, currentIndex, time } from '../sprints';
import { velocities, type Velocity } from '../sprintReview';
import { countsIn, type PaceInput } from './input';
import {
  combine,
  futureSprints,
  runs,
  simulate,
  summarizeRuns,
  type FutureSprint,
  type Simulation,
} from './monteCarlo';
import { formatNumber } from './stats';
import { MONTHS } from './burndown';
import { teamInput } from './teamPace';
import { sprintSummaries } from './velocity';

/** How many finished sprints the burndown goes back, and the forecast draws from. */
const LAST = 8;
/** Fewer finished sprints than this: no chart, a note. */
export const MIN_SPRINTS = 3;
export const RUNS = 2000;
/** Any fixed seed: the same data gives the same forecast, in screenshots and tests. */
export const SEED = 98;

/**
 * The seed of `team`'s simulation: `SEED` plus a small FNV-1a hash of its name (trimmed, lower
 * case), `SEED` without a team. A team's dates then agree between its own scope and the whole
 * project, while the teams of a whole-project forecast stay independent.
 */
export function teamSeed(team: string | undefined): number {
  const name = team?.trim().toLowerCase() ?? '';
  if (name === '') return SEED;
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return SEED + (h % 1000);
}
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
  /** Finished sprints' velocities, last `LAST`, in column order. The default team's with `teams`. */
  sample: Velocity[];
  /** The whole project at each team's own pace (`PaceInput.teams`); absent otherwise. */
  teams?: TeamsPlan;
}

/** One team's part of a whole-project forecast. */
export interface TeamPlan {
  team: string;
  /** The Sprint view's input as the team sees it: its sprints, its cards. */
  input: PaceInput;
  sample: Velocity[];
}

export interface TeamsPlan {
  /** The default team first, then each other team that owns a card and can be forecast. */
  parts: TeamPlan[];
  /** The team an item counts for: its owner, or the default team when its owner cannot be forecast. */
  owner: (id: number) => string;
  /** Teams that own cards but cannot be forecast (too few sprints, no velocity), and why. */
  moved: { team: string; why: string }[];
  /** The owner before `moved`: for the notes about the moved teams. */
  ownerBefore: (id: number) => string;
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

/**
 * Velocities of the finished sprints and the instants to fetch, from the Sprint view's model. With
 * the whole project's teams (`input.teams`), each team's own sprints and cards (`teamInput`): the
 * boundaries and `sample` are the default team's, and `teams` holds every team's part. A team with
 * fewer than `MIN_SPRINTS` finished sprints, or no velocity, cannot be forecast: its cards count for
 * the default team.
 */
export function forecastPlan(input: PaceInput): ForecastPlan {
  const ft = input.teams;
  if (!ft) return basePlan(input);
  const ownerBefore = (id: number): string => ft.owner.get(id) ?? ft.fallback;
  const able = new Set([ft.fallback]);
  const moved: TeamsPlan['moved'] = [];
  const others: { team: string; iterations: (typeof ft.teams)[number]['iterations'] }[] = [];
  for (const t of ft.teams) {
    if (t.team === ft.fallback) continue;
    const own = teamInput(input, t.iterations, (id) => ownerBefore(id) === t.team);
    if (!own.model.groups.some((g) => g.cells.some((c) => c.length > 0))) continue;
    const n = basePlan(own).sample;
    const why =
      n.length < MIN_SPRINTS
        ? `${n.length} finished sprint${n.length === 1 ? '' : 's'} with dates`
        : n.some((v) => v.value > 0)
          ? null
          : `no points done in its last ${n.length} sprints`;
    if (why) moved.push({ team: t.team, why });
    else {
      able.add(t.team);
      others.push(t);
    }
  }
  const owner = (id: number): string => {
    const o = ownerBefore(id);
    return able.has(o) ? o : ft.fallback;
  };
  const main = ft.teams.find((t) => t.team === ft.fallback);
  const parts = [...(main ? [main] : []), ...others].map((t): TeamPlan => {
    const own = teamInput(input, t.iterations, (id) => owner(id) === t.team);
    return { team: t.team, input: own, sample: basePlan(own).sample };
  });
  const first = parts[0];
  const base = first ? basePlan(first.input) : basePlan(input);
  // The boundaries are the default team's sprint starts: their `sprint` back to the project's columns.
  const at = columnIndex(input.model.columns);
  const cols = first?.input.model.columns ?? input.model.columns;
  const boundaries = base.boundaries.map((b) =>
    b.sprint === null ? b : { ...b, sprint: at.get(cols[b.sprint]?.path ?? '') ?? null },
  );
  return { ...base, boundaries, teams: { parts, owner, moved, ownerBefore } };
}

function basePlan(input: PaceInput): ForecastPlan {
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
  /**
   * Edge cases and caveats, in reading order: an item's, and each team's part of a whole-project
   * forecast. Empty for a team's whole backlog.
   */
  notes: string[];
  /**
   * The whole project at each team's own pace: `future` holds every team's sprint ends, named after
   * the sprints ending then, and the outcomes are dates (team sprint names differ).
   */
  byDate?: boolean;
  /** Each contributing team's part, with `byDate`. */
  teams?: TeamForecast[];
  /** With `byDate`: the team whose sprint starts the burndown's points are (the default team). */
  sprintsOf?: string;
}

/** One team's part of a whole-project forecast. */
export interface TeamForecast {
  team: string;
  /** Its open points now. */
  left: number;
  sim: Simulation | null;
  /** Its own forecast sprints. */
  future: FutureSprint[];
  /** How many finished sprints its velocities come from. */
  sample: number;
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
  return (
    remainingBy(input, result, boundaries, item, () => '')?.map(({ b, by }) => ({ b, remaining: by.get('') ?? 0 })) ??
    null
  );
}

/** `remainingAt`, split by `key` of each item (its team). */
function remainingBy(
  input: PaceInput,
  result: HistoryResult,
  boundaries: Boundary[],
  item: ItemScope | undefined,
  key: (id: number) => string,
): { b: Boundary; by: Map<string, number> }[] | null {
  const counts = countsIn(input);
  const byInstant = new Map(result.snapshots.map((snap) => [snap.instant, snap]));
  let pointed = false;
  const out: { b: Boundary; by: Map<string, number> }[] = [];
  for (const b of boundaries) {
    const snap = byInstant.get(b.instant);
    if (!snap) continue;
    const by = new Map<string, number>();
    // One item: only it and what is below it at that instant (as the structure was then).
    const scope = item ? subtree(snap.items, item.id) : null;
    for (const it of snap.items) {
      if (scope && !scope.has(it.id)) continue;
      if (it.points === null || !counts(it)) continue;
      pointed = true;
      if (it.state_category !== 'completed' && it.state_category !== 'removed') {
        const k = key(it.id);
        by.set(k, (by.get(k) ?? 0) + it.points);
      }
    }
    out.push({ b, by });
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
  if (plan.teams) return teamsSimulated(input, plan, plan.teams, result, points, item);
  const { sprints, firstFraction, lengthDays } = futureSprints(input.model.columns, input.asOf, MAX_SPRINTS);
  const left = points.at(-1)?.remaining ?? 0;
  const sim =
    left > 0
      ? simulate(
          left,
          plan.sample.map((v) => v.value),
          { runs: RUNS, seed: teamSeed(input.team), maxSprints: MAX_SPRINTS, firstFraction },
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

/**
 * The whole project at each team's own pace: each team's open points now (by `owner`, the items as
 * they are now) drawn from its own velocities over its own sprints, the runs combined (`combine`):
 * a run is done when its last team is. The burndown (`points`) stays the whole backlog's.
 */
function teamsSimulated(
  input: PaceInput,
  plan: ForecastPlan,
  teams: TeamsPlan,
  result: HistoryResult,
  points: Forecast['points'],
  item?: ItemScope,
): Forecast {
  const last = points.at(-1)?.b;
  const lastOnly = last ? [last] : [];
  const lefts = remainingBy(input, result, lastOnly, item, teams.owner)?.[0]?.by ?? new Map<string, number>();
  const before = remainingBy(input, result, lastOnly, item, teams.ownerBefore)?.[0]?.by ?? new Map<string, number>();
  const now = last?.at ?? time(input.asOf) ?? 0;
  const parts = teams.parts
    .map((p) => {
      const left = lefts.get(p.team) ?? 0;
      const f = futureSprints(p.input.model.columns, input.asOf, MAX_SPRINTS);
      const values = p.sample.map((v) => v.value);
      const r =
        left > 0
          ? runs(left, values, {
              runs: RUNS,
              seed: teamSeed(p.team),
              maxSprints: MAX_SPRINTS,
              firstFraction: f.firstFraction,
            })
          : null;
      return { team: p.team, left, sample: p.sample.length, future: f.sprints, runs: r };
    })
    .filter((p) => p.left > 0);
  const ready = parts.every((p) => p.runs !== null);
  const c = ready
    ? combine(parts.flatMap((p) => (p.runs ? [{ runs: p.runs, ends: p.future.map((f) => f.end) }] : [])))
    : null;
  const future: FutureSprint[] = (c?.steps ?? []).map((end) => {
    const ending = parts.flatMap((p) => p.future.filter((f) => f.end === end));
    return { name: ending.map((f) => f.name).join(' / '), end, extrapolated: ending.some((f) => f.extrapolated) };
  });
  const breakdown: TeamForecast[] = parts.map((p) => ({
    team: p.team,
    left: p.left,
    sim: p.runs && summarizeRuns(p.runs),
    future: p.future,
    sample: p.sample,
  }));
  // One team: the sentence says it all.
  const notes = breakdown.length > 1 ? breakdown.map((t) => teamNote(t, now)) : [];
  const fallback = teams.parts[0]?.team ?? '';
  for (const m of teams.moved) {
    const left = before.get(m.team) ?? 0;
    if (left > 0) {
      notes.push(
        `${m.team} cannot be forecast (${m.why}): its ${formatNumber(left)} pts count at the pace of ${fallback}.`,
      );
    }
  }
  return {
    points,
    sim: c?.sim ?? null,
    future,
    lengthDays: futureSprints(teams.parts[0]?.input.model.columns ?? [], input.asOf, 1).lengthDays,
    sample: plan.sample,
    warnings: result.warnings,
    filtered: isFiltered(input),
    ...(item ? { item } : {}),
    notes,
    byDate: true,
    teams: breakdown,
    sprintsOf: fallback,
  };
}

/** `Atlas Platform: 34 pts at the pace of its last 6 sprints, 50% likely done by Platform 9 (ends 5 Jun), ...`. */
function teamNote(t: TeamForecast, now: number): string {
  const head = `${t.team}: ${formatNumber(t.left)} pts`;
  if (!t.sim) return `${head}, no forecast: no points done in its last ${t.sample} sprints.`;
  const at = (k: number | null): string => {
    if (k === null) return 'not within 100 sprints';
    const f = t.future[k - 1];
    return f ? `${f.name} (ends ${day(lastDay(f.end), now)})` : '';
  };
  return `${head} at the pace of its last ${t.sample} sprints, 50% likely done by ${at(t.sim.done50)}, 85% by ${at(t.sim.done85)}.`;
}

/** What a velocity attributed to one item means; always the first note of an item forecast. */
export const ATTRIBUTION_NOTE =
  "Assumes the team's whole velocity goes to this item. Other work in the same sprints competes for it, " +
  'so read the dates as the earliest realistic ones.';

/** `ATTRIBUTION_NOTE` for the whole project at each team's own pace. */
export const TEAMS_ATTRIBUTION_NOTE =
  "Assumes each team's whole velocity goes to this item. Other work in the same sprints competes for it, " +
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
 * points were ever under it. For a named team the velocity is that team's. For the whole project with
 * its teams (`input.teams`), each team's part of the item at its own pace (`teamsSimulated`).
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
  d.notes.unshift(datesOnly(d) ? TEAMS_ATTRIBUTION_NOTE : ATTRIBUTION_NOTE);
  if (item.category === 'completed' || item.category === 'removed') {
    const left = forecastNow(d).left;
    const what = item.category === 'removed' ? 'removed' : 'done';
    d.notes.push(
      `${item.label} is already ${what} (${item.state}).` +
        (left > 0 ? ` ${formatNumber(left)} pts under it are still open; no forecast is made.` : ''),
    );
    d.sim = null;
  } else if (d.sim && d.sim.done85 === 1) {
    d.notes.push(
      datesOnly(d)
        ? `Little is left: it is likely done by ${forecastStepName(d, 1)}.`
        : `Little is left: it is likely done within ${d.future[0]?.name ?? 'the next sprint'}.`,
    );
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

/** Whether the outcomes are dates: several teams' sprints (`byDate`); one team's keep their names. */
function datesOnly(d: Forecast): boolean {
  return d.byDate === true && (d.teams?.length ?? 0) > 1;
}

/** "Sprint 9 (ends 5 Jun)" for forecast sprint `k`; "5 Jun" by date (`datesOnly`). */
export function forecastOutcome(d: Forecast, k: number | null): string {
  if (k === null) return datesOnly(d) ? 'not within the next 100 sprints of each team' : 'not within 100 sprints';
  const f = d.future[k - 1];
  if (!f) return '';
  const date = day(lastDay(f.end), forecastNow(d).now);
  return datesOnly(d) ? date : `${f.name} (ends ${date})`;
}

/** The short name of forecast step `k`: the sprint's name, or its last day by date (`datesOnly`). */
export function forecastStepName(d: Forecast, k: number): string {
  const f = d.future[k - 1];
  if (!f) return '';
  return datesOnly(d) ? day(lastDay(f.end), forecastNow(d).now) : f.name;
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
  if (d.byDate) {
    const teams = d.teams ?? [];
    const runs = `${sim.runs.toLocaleString('en')} simulated runs`;
    const outcomes = `50% likely done by ${forecastOutcome(d, sim.done50)}, 85% likely by ${forecastOutcome(d, sim.done85)}`;
    const one = teams.length === 1 ? teams[0] : undefined;
    if (one) {
      let s = `${fmt(left)} pts left${scope}. At the pace of ${one.team}'s last ${one.sample} sprints (${runs}): ${outcomes}.`;
      if (extrapolated) s += ` Past its last planned sprint, dates assume its usual sprint length.`;
      return s;
    }
    let s = `${fmt(left)} pts left${scope}, across ${teams.length} teams, each at its own pace (${runs}): ${outcomes}, when the last team is done.`;
    if (extrapolated) s += " Past a team's last planned sprint, its dates assume its usual sprint length.";
    return s;
  }
  let sentence =
    `${fmt(left)} pts left${scope}. At the pace of the last ${sim.sample} sprints (${sim.runs.toLocaleString('en')} simulated runs): ` +
    `50% likely done by ${forecastOutcome(d, sim.done50)}, 85% likely by ${forecastOutcome(d, sim.done85)}.`;
  if (extrapolated) sentence += ` From ${extrapolated.name} on, dates assume the usual ${d.lengthDays}-day sprint.`;
  return sentence;
}
