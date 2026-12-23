import type { WorkItem } from '../../api/generated/WorkItem';
import { hashText } from '../hash';
import { highestLevelWithCards, visibleLevels } from '../mapModel';
import {
  forecastEnd,
  forecastNow,
  forecastOf,
  forecastPlan,
  forecastSentence,
  lastDay,
  MIN_SPRINTS,
  type ForecastPlan,
} from '../pace/forecast';
import type { PaceInput } from '../pace/input';
import { forecastInput, type ForecastBase } from '../pace/itemForecast';
import { levelInput } from '../pace/points';
import { calendarDays, localDayStart } from '../sprints';
import type { KeptItem } from './changes';

export type Outcome =
  { kind: 'date'; day: string } | { kind: 'beyond' } | { kind: 'done' } | { kind: 'none'; why: string };

export interface KeptForecast {
  outcome: Outcome;
  // Fingerprint of the level and units it was measured in: days from another measure are not split.
  measure: string;
}

export interface Setup {
  input: PaceInput;
  plan: ForecastPlan;
  level: number;
  measure: string;
}

// The level the points-or-count rule uses, so the date does not move when another Cards level is picked.
function countedLevel(base: ForecastBase, items: readonly WorkItem[]): number {
  const { profile, model, units } = base;
  const types = units?.types;
  const at = types ? profile.levels.findIndex((l) => l.types.some((t) => types.has(t))) : -1;
  if (at >= 0) return at;
  const iterations = model.columns.flatMap(({ path, name, start, finish }) =>
    path === null ? [] : [{ path, name, start, finish }],
  );
  const top = visibleLevels(profile)[0] ?? 0;
  return highestLevelWithCards({ items, iterations }, profile, top) ?? model.cardLevel;
}

export function forecastSetup(base: ForecastBase, own: readonly WorkItem[]): Setup {
  const level = countedLevel(base, own);
  const input = { ...levelInput(forecastInput(base), own, level), visible: () => true };
  const units = base.units?.teams.map((t) => [t.team, t.unit]) ?? [];
  const measure = hashText(JSON.stringify([base.profile.levels[level]?.types, units]));
  return { input, plan: forecastPlan(input), level, measure };
}

// Items go to the team they had when they were kept; a team without a pace of its own still borrows the first one's.
function ownedBy(plan: ForecastPlan, items: readonly KeptItem[]): ForecastPlan {
  const { teams } = plan;
  if (!teams) return plan;
  const able = new Set(teams.parts.map((p) => p.team));
  const fallback = teams.parts[0]?.team ?? '';
  const own = new Map(items.map((it) => [it.id, it.team ?? fallback]));
  const ownerBefore = (id: number): string => own.get(id) ?? fallback;
  const owner = (id: number): string => (able.has(ownerBefore(id)) ? ownerBefore(id) : fallback);
  return { ...plan, teams: { ...teams, owner, ownerBefore } };
}

const two = (n: number): string => String(n).padStart(2, '0');

function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

export function outcomeOf({ input, plan }: Setup, items: readonly KeptItem[]): { outcome: Outcome; leftOut: number } {
  const n = plan.sample.length;
  if (n < MIN_SPRINTS) {
    const why = `${MIN_SPRINTS} finished sprints with dates are needed, there ${n === 1 ? 'is' : 'are'} ${n}.`;
    return { outcome: { kind: 'none', why }, leftOut: 0 };
  }
  const d = forecastOf(
    input,
    ownedBy(plan, items),
    items.map(({ blocked, ...it }) => ({ ...it, title: '', parent: null, blocked_flag: blocked })),
  );
  if ('note' in d) return { outcome: { kind: 'none', why: d.note }, leftOut: 0 };
  const { leftOut, sim } = d;
  const { left } = forecastNow(d);
  if (left <= 0 && leftOut === 0) return { outcome: { kind: 'done' }, leftOut };
  if (left <= 0 || !sim) {
    const why = forecastSentence(d).replace(/^No forecast( in points)?: /, '');
    return { outcome: { kind: 'none', why }, leftOut };
  }
  if (sim.done50 === null) return { outcome: { kind: 'beyond' }, leftOut };
  return { outcome: { kind: 'date', day: localDay(lastDay(forecastEnd(d, sim.done50))) }, leftOut };
}

function daysTo(from: Outcome, to: Outcome): number | null {
  if (from.kind !== 'date' || to.kind !== 'date') return null;
  const [a, b] = [localDayStart(from.day), localDayStart(to.day)];
  return a === null || b === null ? null : calendarDays(a, b);
}

export interface Split {
  total: number;
  items: number;
  history: number;
}

// `between` is the forecast of the kept items with today's pace. What moved up to there is new history, time that
// passed included; the rest is the items. The two always add up to the total.
export function splitDays(was: Outcome, between: Outcome, now: Outcome): Split | null {
  const history = daysTo(was, between);
  const items = daysTo(between, now);
  return history === null || items === null ? null : { total: history + items, items, history };
}
