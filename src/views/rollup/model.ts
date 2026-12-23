import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { columnIndex, mapColumns, type MapColumn, type MapModel } from '../../domain/mapModel';
import { AVERAGE_METHOD_LABEL, day, lastDay, MIN_SPRINTS } from '../../domain/pace/forecast';
import { formatNumber, pointsAmount } from '../../domain/pace/stats';
import { pointedBelow } from '../../domain/pace/points';
import { futureSprints } from '../../domain/pace/monteCarlo';
import type { ForecastTeams } from '../../domain/pace/teamPace';
import {
  leftOutShort,
  leftOutText,
  queueOf,
  unitOfTeam,
  unitWhy,
  whyText,
  type OpenWork,
  type PaceUnits,
  type Queue,
} from '../../domain/pace/teamUnit';
import { unitWords, type BurndownUnit } from '../../domain/pace/unit';
import { columnEnd, columnStart, dateOrder, isFinished, time } from '../../domain/sprints';
import {
  childrenIndex,
  descendantsIn,
  isBlocked,
  isDependencyItem,
  isDone,
  tally,
  type Tally,
} from '../../domain/workspace';
import { plural } from '../shared/format';

export function descendantsOf(id: number, kids: ReadonlyMap<number, WorkItem[]>): WorkItem[] {
  return descendantsIn(id, kids).sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.id - b.id);
}

export interface CardWork {
  work: WorkItem[];
  subtree: WorkItem[];
}

// Stop at nested cards so each card owns its work and group totals count no item twice.
export function cardWorkFinder(
  model: Pick<MapModel, 'groups'>,
  items: Iterable<WorkItem>,
): (card: WorkItem) => CardWork {
  const cards = new Set(model.groups.flatMap((g) => g.cells.flat().map((c) => c.id)));
  const kids = childrenIndex([...items].filter((it) => !cards.has(it.id)));
  const known = new Map<number, CardWork>();
  return (card) => {
    let own = known.get(card.id);
    if (!own) {
      const below = descendantsOf(card.id, kids);
      own = { work: below.length > 0 ? below : [card], subtree: [card, ...below] };
      known.set(card.id, own);
    }
    return own;
  };
}

export function columnRanks(columns: readonly MapColumn[]): number[] {
  const ranks: number[] = [];
  dateOrder(columns).forEach((i, rank) => (ranks[i] = rank));
  return ranks;
}

export function columnLookup(columns: readonly MapColumn[]): (iteration: string) => number {
  const idx = columnIndex(columns);
  const unplanned = columns.length - 1;
  return (iteration) => idx.get(iteration) ?? unplanned;
}

export interface Summary {
  tally: Tally;
  blocked: number;
  deps: number;
  late: number;
  ownBlocked: boolean;
  ownDep: boolean;
  ownLate: boolean;
  selfCounted: boolean;
  lateBelow: number;
  first: number | null;
  last: number | null;
  unplanned: boolean;
}

export function summarize(
  work: readonly WorkItem[],
  subtree: readonly WorkItem[],
  profile: Profile,
  isLate: (it: WorkItem) => boolean,
  columnOf: (iteration: string) => number,
  ranks: readonly number[],
  self: WorkItem | null,
): Summary {
  let blocked = 0;
  let deps = 0;
  let late = 0;
  for (const it of subtree) {
    if (isDone(it)) continue;
    if (isBlocked(it, profile)) blocked += 1;
    if (isDependencyItem(it, profile)) deps += 1;
    if (isLate(it)) late += 1;
  }
  const unplannedIdx = ranks.length - 1;
  const rank = (c: number): number => ranks[c] ?? c;
  let first: number | null = null;
  let last: number | null = null;
  let unplanned = false;
  for (const it of work) {
    if (isDone(it)) continue;
    const c = columnOf(it.iteration);
    if (c === unplannedIdx) unplanned = true;
    else {
      if (first === null || rank(c) < rank(first)) first = c;
      if (last === null || rank(c) > rank(last)) last = c;
    }
  }
  const open = self !== null && !isDone(self) ? self : null;
  const ownBlocked = open !== null && isBlocked(open, profile);
  const ownDep = open !== null && isDependencyItem(open, profile);
  const ownLate = open !== null && isLate(open);
  const selfCounted = self !== null && subtree.includes(self);
  const lateBelow = late - Number(ownLate && selfCounted);
  return {
    tally: tally(work),
    blocked,
    deps,
    late,
    ownBlocked,
    ownDep,
    ownLate,
    selfCounted,
    lateBelow,
    first,
    last,
    unplanned,
  };
}

export function groupRow(item: Pick<WorkItem, 'id' | 'title'> | null): { value: string; title: string } {
  return item ? { value: `g${item.id}`, title: item.title } : { value: 'g-null', title: 'Ungrouped' };
}

// Resolve Fluent tree navigation against the full list because offscreen rows have no DOM nodes.
export function rowAfterKey(
  rows: ReadonlyArray<{ value: string; parent: string | undefined; title: string }>,
  at: number,
  type: string,
  key: string,
): number {
  const row = rows[at];
  if (!row) return -1;
  switch (type) {
    case 'ArrowDown':
      return at + 1 < rows.length ? at + 1 : -1;
    case 'ArrowUp':
      return at - 1;
    case 'Home':
      return 0;
    case 'End':
      return rows.length - 1;
    case 'ArrowLeft':
      return rows.findIndex((r) => r.value === row.parent);
    case 'ArrowRight':
      return rows[at + 1]?.parent === row.value ? at + 1 : -1;
    case 'TypeAhead': {
      const starts = (r: { title: string }): boolean => r.title.trim().charAt(0).toLowerCase() === key.toLowerCase();
      const next = rows.findIndex((r, i) => i > at && starts(r));
      return next >= 0 ? next : rows.findIndex(starts);
    }
    default:
      return -1;
  }
}

export const doneText = (t: Tally): string => `${t.done}/${t.count}`;
export const pointsText = (t: Tally): string =>
  t.points > 0 ? `${formatNumber(t.donePoints)}/${pointsAmount(t.points)}` : '';

const DONE_REM = { min: 8.5, max: 14, perChar: 0.5, gap: 0.5 };

// Cap the shared count column so large totals wrap instead of squeezing the other columns.
export function doneWidth(tallies: readonly Tally[]): number {
  const chars = Math.max(0, ...tallies.map((t) => doneText(t).length + pointsText(t).length));
  return Math.min(DONE_REM.max, Math.max(DONE_REM.min, chars * DONE_REM.perChar + DONE_REM.gap));
}

export interface Forecast {
  perSprint: number;
  unit: 'pts' | 'items';
  remaining: number;
  leftOut: number;
  sprints: number;
}

export function forecast(
  work: readonly WorkItem[],
  columns: readonly MapColumn[],
  asOf: string,
  units?: PaceUnits,
  subtree: readonly WorkItem[] = work,
): Forecast | null {
  const counted = countable(work, subtree, units);
  const weights = weigh(work, units?.types);
  const own = units?.unit === 'count' || !counted.some((w) => weights.points(w) > 0) ? 'count' : 'points';
  const { unit, left, leftOut } = queueOf(own, openWork(counted, weights));
  const pace = paceOf(counted, columns, asOf, weights[unit], false);
  if (pace.finished === 0 || pace.perSprint <= 0 || left <= 0) return null;
  const { perSprint } = pace;
  const sprints = Math.ceil(left / perSprint);
  return { perSprint, unit: unit === 'points' ? 'pts' : 'items', remaining: left, leftOut, sprints };
}

// Use the forecast's level: the cards' own, or the nearest one below when no card has points.
// A story's points then count and its tasks' points do not. Without any points in the project,
// there is no such level and all work below a card counts.
export function levelUnits(
  units: PaceUnits,
  profile: Profile,
  model: Pick<MapModel, 'groupLevel' | 'cardLevel'>,
  items: Iterable<WorkItem>,
): PaceUnits {
  if (units.types === null) return units;
  const level = pointedBelow(profile, model, items) ?? model.cardLevel;
  return { ...units, types: new Set(profile.levels[level]?.types ?? []) };
}

// Count only the level carrying points so tasks below it do not inflate the total.
function weigh(work: readonly WorkItem[], types: PaceUnits['types'] = null): Record<BurndownUnit, Weight> {
  const inWork = new Set(work);
  const atLevel = (w: WorkItem): boolean => (types ? types.has(w.item_type) : inWork.has(w));
  return {
    points: (w) => (atLevel(w) ? (w.points ?? 0) : 0),
    count: (w) => (atLevel(w) ? 1 : 0),
  };
}

type Weight = (w: WorkItem) => number;

function openWork(
  items: readonly WorkItem[],
  { points, count }: Record<BurndownUnit, Weight>,
  lent: (w: WorkItem) => boolean = () => false,
): OpenWork {
  const open = items.filter((w) => !isDone(w));
  const sum = (weight: Weight, of: readonly WorkItem[]): number => of.reduce((n, w) => n + weight(w), 0);
  const bare = open.filter((w) => !hasPoints(w));
  return {
    points: sum(points, open),
    items: sum(count, open),
    unestimated: sum(count, bare),
    borrowed: sum(count, bare.filter(lent)),
  };
}

const hasPoints = (w: WorkItem): boolean => w.state_category !== 'removed' && (w.points ?? 0) > 0;

// `work` holds the items below a card, `subtree` also the card itself.
// With a counted level the card must be in, or a story with tasks would be lost.
const countable = (work: readonly WorkItem[], subtree: readonly WorkItem[], units: PaceUnits | undefined): WorkItem[] =>
  (units?.types ? subtree : work).filter((w) => w.state_category !== 'removed');

function paceOf(
  counted: readonly WorkItem[],
  columns: readonly MapColumn[],
  asOf: string,
  weight: Weight,
  dated: boolean,
): { perSprint: number; remaining: number; finished: number } {
  const sprints = columns.filter(
    (c) => c.path !== null && isFinished(c, asOf) && (!dated || (columnStart(c) !== null && columnEnd(c) !== null)),
  );
  const remaining = counted.filter((w) => !isDone(w)).reduce((s, w) => s + weight(w), 0);
  if (sprints.length === 0) return { perSprint: 0, remaining, finished: 0 };
  const bounds = sprints.map((s) => ({
    start: columnStart(s) ?? -Infinity,
    end: columnEnd(s) as number,
  }));
  let closed = 0;
  for (const w of counted) {
    if (w.state_category !== 'completed' || !w.closed) continue;
    const t = Date.parse(w.closed);
    if (Number.isNaN(t)) continue;
    if (bounds.some((b) => t >= b.start && t < b.end)) closed += weight(w);
  }
  return { perSprint: closed / sprints.length, remaining, finished: sprints.length };
}

export interface TeamPart {
  team: string;
  unit: 'pts' | 'items';
  remaining: number;
  perSprint: number;
  sprints: number;
  end: number;
  extrapolated: boolean;
}

export interface TeamsForecast {
  unit: 'pts' | 'items';
  remaining: number;
  leftOut: number;
  end: number;
  extrapolated: boolean;
  parts: TeamPart[];
  moved: { team: string; remaining: number; why: string }[];
  fallback: string;
}

export function teamsForecast(
  work: readonly WorkItem[],
  teams: ForecastTeams,
  asOf: string,
  units?: PaceUnits,
  subtree: readonly WorkItem[] = work,
): TeamsForecast | null {
  const counted = countable(work, subtree, units);
  const weights = weigh(work, units?.types);
  const pointed = counted.some((w) => weights.points(w) > 0);
  const ownUnit = (team: string): BurndownUnit =>
    pointed && (!units || unitOfTeam(units, team) === 'points') ? 'points' : 'count';
  const queues = new Map<string, Queue>();
  const weightOf = (team: string): Weight => weights[queues.get(team)?.unit ?? ownUnit(team)];
  const before = (id: number): string => teams.owner.get(id) ?? teams.fallback;
  const columnsOf = new Map(teams.teams.map((t) => [t.team, mapColumns([...t.iterations])]));
  const able = new Set([teams.fallback]);
  const borrowers: { team: string; why: string; own: WorkItem[] }[] = [];
  for (const t of teams.teams) {
    if (t.team === teams.fallback) continue;
    const own = counted.filter((w) => before(w.id) === t.team);
    if (own.length === 0) continue;
    const pace = paceOf(own, columnsOf.get(t.team) ?? [], asOf, weightOf(t.team), true);
    const n = pace.finished;
    const why =
      n < MIN_SPRINTS
        ? `${plural(n, 'finished sprint')} with dates`
        : pace.perSprint > 0
          ? null
          : `nothing closed in its ${n} finished sprints`;
    if (why === null) able.add(t.team);
    else borrowers.push({ team: t.team, why, own });
  }
  const owner = (id: number): string => (able.has(before(id)) ? before(id) : teams.fallback);
  // Work of teams that use this team's pace; openWork counts only the items without points as borrowed.
  for (const team of able) {
    const its = counted.filter((w) => owner(w.id) === team);
    queues.set(
      team,
      queueOf(
        ownUnit(team),
        openWork(its, weights, (w) => before(w.id) !== team),
      ),
    );
  }
  const moved = borrowers.flatMap(({ team, why, own }) => {
    const { remaining } = paceOf(own, [], asOf, weightOf(teams.fallback), true);
    return remaining > 0 ? [{ team, remaining, why }] : [];
  });
  const parts: TeamPart[] = [];
  for (const t of teams.teams) {
    if (!able.has(t.team)) continue;
    const columns = columnsOf.get(t.team) ?? [];
    const pace = paceOf(
      counted.filter((w) => owner(w.id) === t.team),
      columns,
      asOf,
      weightOf(t.team),
      false,
    );
    const remaining = queues.get(t.team)?.left ?? 0;
    if (remaining <= 0) continue;
    // The default team's pace unknown: no forecast.
    if (pace.perSprint <= 0) return null;
    const sprints = Math.ceil(remaining / pace.perSprint);
    const last = futureSprints(columns, asOf, sprints).sprints[sprints - 1];
    if (!last) return null;
    parts.push({
      team: t.team,
      unit: queues.get(t.team)?.unit === 'points' ? 'pts' : 'items',
      remaining,
      perSprint: pace.perSprint,
      sprints,
      end: last.end,
      extrapolated: last.extrapolated,
    });
  }
  if (parts.length === 0) return null;
  parts.sort((a, b) => Number(b.team === teams.fallback) - Number(a.team === teams.fallback));
  const latest = parts.reduce((a, b) => (b.end > a.end ? b : a));
  const same = parts.every((p) => p.unit === parts[0]?.unit);
  const names = new Set(parts.map((p) => p.team));
  const open = counted.filter((w) => !isDone(w) && names.has(owner(w.id)));
  return {
    unit: same ? (parts[0]?.unit ?? 'items') : 'items',
    remaining: same ? parts.reduce((s, p) => s + p.remaining, 0) : open.reduce((s, w) => s + weights.count(w), 0),
    leftOut: [...queues.values()].reduce((n, q) => n + q.leftOut, 0),
    end: latest.end,
    extrapolated: latest.extrapolated,
    parts,
    moved,
    fallback: teams.fallback,
  };
}

function unitReason(units: PaceUnits, unit: 'pts' | 'items', parts: readonly TeamPart[] = []): string {
  if (units.unit !== 'points' || unit === 'pts') return unitWhy(units);
  const counting = units.teams.filter((t) => t.unit === 'count' && parts.some((p) => p.team === t.team));
  const changed = parts.some((p) => p.unit === 'items' && !counting.some((t) => t.team === p.team));
  return [
    ...counting.map((t) => `${t.team}: ${whyText(t)}`),
    ...(changed || counting.length === 0
      ? [
          "Estimated in items: either none of this group's open work has points, or it includes work from another team without points.",
        ]
      : []),
  ].join('. ');
}

export function estimateWhy(
  units: PaceUnits,
  f: { unit: 'pts' | 'items'; leftOut: number; parts?: readonly TeamPart[] },
): string {
  const why = unitReason(units, f.unit, f.parts);
  return f.leftOut > 0 ? `${why.replace(/\.$/, '')}. ${leftOutText(f.leftOut)}` : why;
}

export const estimateAmount = (n: number, unit: 'pts' | 'items'): string =>
  unitWords(unit === 'pts' ? 'points' : 'count').amount(Math.round(n * 10) / 10);

export const leftOutPart = (n: number): string => (n > 0 ? `; ${leftOutShort(n)}` : '');

export function teamsForecastText(f: TeamsForecast, asOf: string): string {
  const by = day(lastDay(f.end), time(asOf) ?? f.end);
  const sprints = (k: number): string => plural(k, 'sprint');
  const moved = f.moved.map((m) => `; ${m.team} uses ${f.fallback}'s pace: ${m.why}`).join('') + leftOutPart(f.leftOut);
  const one = f.parts.length === 1 ? f.parts[0] : undefined;
  if (one) {
    return (
      `≈ ${plural(one.sprints, `${one.team} sprint`)} left, done by ${by} ` +
      `(${AVERAGE_METHOD_LABEL}: ${estimateAmount(f.remaining, f.unit)} remaining, avg ${estimateAmount(one.perSprint, f.unit)}/sprint${moved})`
    );
  }
  const parts = f.parts
    .map((p) => `${p.team}: ${sprints(p.sprints)} at ${estimateAmount(p.perSprint, p.unit)}/sprint`)
    .join('; ');
  return (
    `≈ done by ${by}, each team at its own pace ` +
    `(${AVERAGE_METHOD_LABEL}: ${estimateAmount(f.remaining, f.unit)} remaining; ${parts}${moved})`
  );
}
