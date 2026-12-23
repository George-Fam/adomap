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
import { MONTHS } from './burndown';
import { teamInput } from './teamPace';
import { unitOf, unitWords, type BurndownUnit } from './unit';
import { sprintSummaries } from './velocity';

const LAST = 8;
export const MIN_SPRINTS = 3;
export const RUNS = 2000;
// Fixed seed so the same data gives deterministic forecasts in screenshots and tests.
export const SEED = 98;

// Hash the team name (FNV-1a) so a team's forecast matches between its own scope and whole-project mode while staying independent of other teams.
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
const MAX_SPRINTS = 100;

export interface Boundary {
  label: string;
  at: number;
  instant: string;
  sprint: number | null;
}

export interface ForecastPlan {
  boundaries: Boundary[];
  sample: Velocity[];
  teams?: TeamsPlan;
}

export interface TeamPlan {
  team: string;
  input: PaceInput;
  sample: Velocity[];
}

export interface TeamsPlan {
  parts: TeamPlan[];
  owner: (id: number) => string;
  moved: { team: string; why: string }[];
  ownerBefore: (id: number) => string;
}

// History answers use whole-second UTC timestamps without fractional seconds.
function canonical(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
}

export function day(ms: number, ref: number): string {
  const d = new Date(ms);
  const y = d.getFullYear() === new Date(ref).getFullYear() ? '' : ` ${d.getFullYear()}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()] ?? ''}${y}`;
}

export function lastDay(end: number): number {
  const d = new Date(end);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1).getTime();
}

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
          : `no ${unitWords(unitOf(own)).long} done in its last ${n.length} sprints`;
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
  const at = columnIndex(input.model.columns);
  const cols = first?.input.model.columns ?? input.model.columns;
  const boundaries = base.boundaries.map((b) =>
    b.sprint === null ? b : { ...b, sprint: at.get(cols[b.sprint]?.path ?? '') ?? null },
  );
  return { ...base, boundaries, teams: { parts, owner, moved, ownerBefore } };
}

function basePlan(input: PaceInput): ForecastPlan {
  const { model, asOf } = input;
  const perSprint = sprintSummaries(input);
  const sample = velocities(model.columns, perSprint, asOf, input.sprint, unitOf(input) === 'points')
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
  // Skip "Now" when it is within an hour of the previous sprint-start boundary.
  const prev = boundaries.at(-1);
  if (!prev || now - prev.at > 3_600_000)
    boundaries.push({ label: 'Now', at: now, instant: canonical(now), sprint: null });
  return { boundaries, sample };
}

export function forecastPrecheck(plan: ForecastPlan): string | null {
  const n = plan.sample.length;
  if (n < MIN_SPRINTS) {
    return `Full burndown and forecast need ${MIN_SPRINTS} finished sprints with dates; there ${n === 1 ? 'is' : 'are'} ${n}.`;
  }
  return null;
}

export interface Forecast {
  unit: BurndownUnit;
  points: { b: Boundary; remaining: number }[];
  sim: Simulation | null;
  future: FutureSprint[];
  lengthDays: number;
  sample: Velocity[];
  warnings: string[];
  filtered: boolean;
  item?: ItemScope;
  notes: string[];
  byDate?: boolean;
  teams?: TeamForecast[];
  sprintsOf?: string;
}

export interface TeamForecast {
  team: string;
  unit: BurndownUnit;
  left: number;
  sim: Simulation | null;
  future: FutureSprint[];
  sample: number;
}

export interface ItemScope {
  id: number;
  label: string;
  state: string;
  category: StateCategory;
}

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

function isFiltered(input: PaceInput): boolean {
  return input.model.groups.some((g) => g.cells.some((cell) => cell.some((it) => !input.visible(it.id))));
}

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

function remainingBy(
  input: PaceInput,
  result: HistoryResult,
  boundaries: Boundary[],
  item: ItemScope | undefined,
  key: (id: number) => string,
  unit: BurndownUnit = unitOf(input),
): { b: Boundary; by: Map<string, number> }[] | null {
  const counts = countsIn(input);
  const byInstant = new Map(result.snapshots.map((snap) => [snap.instant, snap]));
  let pointed = false;
  const out: { b: Boundary; by: Map<string, number> }[] = [];
  for (const b of boundaries) {
    const snap = byInstant.get(b.instant);
    if (!snap) continue;
    const by = new Map<string, number>();
    const scope = item ? subtree(snap.items, item.id) : null;
    for (const it of snap.items) {
      if (scope && !scope.has(it.id)) continue;
      const amount = unit === 'count' ? 1 : it.points;
      if (amount === null || !counts(it)) continue;
      pointed = true;
      if (it.state_category !== 'completed' && it.state_category !== 'removed') {
        const k = key(it.id);
        by.set(k, (by.get(k) ?? 0) + amount);
      }
    }
    out.push({ b, by });
  }
  return pointed ? out : null;
}

// Return the final boundary when earlier snapshots are empty (a new or freshly imported project), so the chart starts at now instead of rising from 0.
function onlyNow(result: HistoryResult, boundaries: Boundary[]): Boundary | null {
  const byInstant = new Map(result.snapshots.map((snap) => [snap.instant, snap]));
  const reached = boundaries.flatMap((b) => {
    const snap = byInstant.get(b.instant);
    return snap ? [{ b, empty: snap.items.length === 0 }] : [];
  });
  const last = reached.at(-1);
  if (!last || last.empty || reached.length < 2 || !reached.slice(0, -1).every((r) => r.empty)) return null;
  return last.b;
}

export const NO_PAST_NOTE =
  'No history at the recent sprint starts, so the chart begins with what is left now. ' +
  'The forecast pace comes from finished sprints.';

function fromNow(d: Forecast): Forecast | { note: string } {
  if (!d.sim) return { note: forecastSentence(d) };
  return { ...d, notes: [NO_PAST_NOTE, ...d.notes] };
}

export function forecastFrom(input: PaceInput, plan: ForecastPlan, result: HistoryResult): Forecast | { note: string } {
  const only = onlyNow(result, plan.boundaries);
  const points = remainingAt(input, result, only ? [only] : plan.boundaries);
  if (!points || (!only && points.length < 2))
    return { note: `No ${unitWords(unitOf(input)).long} in the backlog history.` };
  const d = simulated(input, plan, result, points);
  return only ? fromNow(d) : d;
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
    unit: unitOf(input),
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
      return { team: p.team, unit: unitOf(p.input), left, sample: p.sample.length, future: f.sprints, runs: r };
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
    unit: p.unit,
    left: p.left,
    sim: p.runs && summarizeRuns(p.runs),
    future: p.future,
    sample: p.sample,
  }));
  // Skip per-team notes when only one team remains; the main sentence already covers it.
  const notes = breakdown.length > 1 ? breakdown.map((t) => teamNote(t, now)) : [];
  const fallback = teams.parts[0]?.team ?? '';
  for (const m of teams.moved) {
    const left = before.get(m.team) ?? 0;
    if (left > 0) {
      notes.push(
        `${m.team} cannot be forecast (${m.why}), so its ${unitWords(unitOf(input)).amount(left)} use ${fallback}'s pace.`,
      );
    }
  }
  return {
    unit: unitOf(input),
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

function teamNote(t: TeamForecast, now: number): string {
  const { long, amount } = unitWords(t.unit);
  const head = `${t.team}: ${amount(t.left)}`;
  if (!t.sim) return `${head}, no forecast: no ${long} done in its last ${t.sample} sprints.`;
  const at = (k: number | null): string => {
    if (k === null) return 'not within 100 sprints';
    const f = t.future[k - 1];
    return f ? `${f.name} (ends ${day(lastDay(f.end), now)})` : '';
  };
  return `${head} at the pace of its last ${t.sample} sprints, 50% likely done by ${at(t.sim.done50)}, 85% by ${at(t.sim.done85)}.`;
}

export const ATTRIBUTION_NOTE =
  "Assumes the team's whole velocity goes to this item. Other work in the same sprints competes for it, " +
  'so read the dates as the earliest realistic ones.';

export const TEAMS_ATTRIBUTION_NOTE =
  "Assumes each team's whole velocity goes to this item. Other work in the same sprints competes for it, " +
  'so read the dates as the earliest realistic ones.';

export function forecastItem(
  input: PaceInput,
  plan: ForecastPlan,
  result: HistoryResult,
  item: ItemScope,
): Forecast | { note: string } {
  const only = onlyNow(result, plan.boundaries);
  const points = remainingAt(input, result, only ? [only] : plan.boundaries, item);
  if (!points || (!only && points.length < 2)) {
    const why = unitOf(input) === 'count' ? 'No items to count under' : 'No points under';
    const fix = unitOf(input) === 'count' ? '' : ' Estimate its cards to forecast it.';
    return { note: `${why} ${item.label}.${fix}` };
  }
  const d = simulated(input, plan, result, points, item);
  d.notes.unshift(datesOnly(d) ? TEAMS_ATTRIBUTION_NOTE : ATTRIBUTION_NOTE);
  if (item.category === 'completed' || item.category === 'removed') {
    const left = forecastNow(d).left;
    const what = item.category === 'removed' ? 'removed' : 'done';
    d.notes.push(
      `${item.label} is already ${what} (${item.state}).` +
        (left > 0
          ? ` ${unitWords(d.unit).amount(left)} under it ${d.unit === 'count' && left === 1 ? 'is' : 'are'} still open; no forecast is made.`
          : ''),
    );
    d.sim = null;
  } else if (d.sim && d.sim.done85 === 1) {
    d.notes.push(
      datesOnly(d)
        ? `Little is left: it is likely done by ${forecastStepName(d, 1)}.`
        : `Little is left: it is likely done within ${d.future[0]?.name ?? 'the next sprint'}.`,
    );
  }
  return only ? fromNow(d) : d;
}

export function forecastNow(d: Forecast): { now: number; left: number } {
  const p = d.points.at(-1);
  return { now: p?.b.at ?? 0, left: p?.remaining ?? 0 };
}

export function forecastEnd(d: Forecast, k: number): number {
  const { now } = forecastNow(d);
  return k === 0 ? now : (d.future[k - 1]?.end ?? now);
}

function datesOnly(d: Forecast): boolean {
  return d.byDate === true && (d.teams?.length ?? 0) > 1;
}

export function forecastOutcome(d: Forecast, k: number | null): string {
  if (k === null) return datesOnly(d) ? 'not within the next 100 sprints of each team' : 'not within 100 sprints';
  const f = d.future[k - 1];
  if (!f) return '';
  const date = day(lastDay(f.end), forecastNow(d).now);
  return datesOnly(d) ? date : `${f.name} (ends ${date})`;
}

export function forecastStepName(d: Forecast, k: number): string {
  const f = d.future[k - 1];
  if (!f) return '';
  return datesOnly(d) ? day(lastDay(f.end), forecastNow(d).now) : f.name;
}

// Shared labels for the two finish-date methods so Rollup, side panel, Overview and MCP tools name them the same way.
export const AVERAGE_METHOD_LABEL = 'simple average';
export const SIMULATION_METHOD_LABEL = 'pace simulation';

export function forecastSentence(d: Forecast): string {
  const text = wholeSentence(d);
  if (!d.item) return text;
  const { left } = forecastNow(d);
  const { long, amount } = unitWords(d.unit);
  if (d.notes.some((n) => n.includes(' is already '))) {
    return `${d.item.label}: already done${left > 0 ? `, with ${amount(left)} still open under it` : ''}.`;
  }
  if (left <= 0) return `${d.item.label}: nothing left, all ${long} under it are done.`;
  return `${d.item.label}: ${text}`;
}

function wholeSentence(d: Forecast): string {
  const { sim, sample } = d;
  const { left } = forecastNow(d);
  const { long, amount } = unitWords(d.unit);
  const horizon = sim ? sim.bands.length - 1 : 0;
  const extrapolated = d.future.slice(0, horizon).find((f) => f.extrapolated);
  const scope = d.filtered ? ' with the current filters' : '';
  if (left <= 0) {
    return d.filtered
      ? `Nothing left with the current filters: all shown ${long} are done.`
      : `Nothing left: all backlog ${long} are done.`;
  }
  if (!sim) return `No forecast: no ${long} were done in the last ${sample.length} finished sprints${scope}.`;
  if (d.byDate) {
    const teams = d.teams ?? [];
    const runs = `${sim.runs.toLocaleString('en')} simulated runs`;
    const outcomes = `50% likely done by ${forecastOutcome(d, sim.done50)}, 85% likely by ${forecastOutcome(d, sim.done85)}`;
    const one = teams.length === 1 ? teams[0] : undefined;
    if (one) {
      let s = `${amount(left)} left${scope}. At the pace of ${one.team}'s last ${one.sample} sprints (${runs}): ${outcomes}.`;
      if (extrapolated) s += ` Past its last planned sprint, dates assume its usual sprint length.`;
      return s;
    }
    let s = `${amount(left)} left${scope}, across ${teams.length} teams, each at its own pace (${runs}): ${outcomes}, when the last team is done.`;
    if (extrapolated) s += " Past a team's last planned sprint, its dates assume its usual sprint length.";
    return s;
  }
  let sentence =
    `${amount(left)} left${scope}. At the pace of the last ${sim.sample} sprints (${sim.runs.toLocaleString('en')} simulated runs): ` +
    `50% likely done by ${forecastOutcome(d, sim.done50)}, 85% likely by ${forecastOutcome(d, sim.done85)}.`;
  if (extrapolated) sentence += ` From ${extrapolated.name} on, dates assume the usual ${d.lengthDays}-day sprint.`;
  return sentence;
}
