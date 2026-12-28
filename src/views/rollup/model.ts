import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { columnIndex, mapColumns, type MapColumn, type MapModel } from '../../domain/mapModel';
import { AVERAGE_METHOD_LABEL, day, lastDay, MIN_SPRINTS } from '../../domain/pace/forecast';
import { formatNumber, formatTotal, isShortened, pointsAmount } from '../../domain/pace/stats';
import { countedInput, levelItems } from '../../domain/pace/points';
import { futureSprints } from '../../domain/pace/monteCarlo';
import type { ForecastTeams } from '../../domain/pace/teamPace';
import {
  assumedText,
  leftOutShort,
  leftOutText,
  perItemOf,
  queueOf,
  unitOfTeam,
  unitWhy,
  whyText,
  type OpenWork,
  type PaceUnits,
} from '../../domain/pace/teamUnit';
import { unitWords, type BurndownUnit } from '../../domain/pace/unit';
import { columnEnd, columnStart, dateOrder, isFinished, time } from '../../domain/sprints';
import {
  byBacklog,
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
  return descendantsIn(id, kids).sort(byBacklog);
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
  counted: readonly WorkItem[],
): Summary {
  const { points, donePoints } = tally(counted);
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
    // Items of every level are done or not, but only one level has the points that count.
    tally: { ...tally(work), points, donePoints },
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
  t.points > 0 ? `${formatTotal(t.donePoints)}/${formatTotal(t.points)}` : '';
export const exactPoints = (t: Tally): string | null =>
  isShortened(t.points) ? `${formatNumber(t.donePoints)}/${pointsAmount(t.points)}` : null;

const NUMBER_REM = { min: 4, max: 9, perChar: 0.55 };

// Every row is a grid of its own, so the widest number sets the column for all of them.
export function numberWidth(texts: readonly string[]): number {
  const chars = Math.max(0, ...texts.map((t) => t.length));
  return Math.min(NUMBER_REM.max, Math.max(NUMBER_REM.min, chars * NUMBER_REM.perChar));
}

export interface Forecast {
  perSprint: number;
  unit: 'pts' | 'items';
  remaining: number;
  leftOut: number;
  sprints: number;
}

// The items of the counted level for each group, in the order of the groups, as the Sprint view and the forecast count
// them; items under no group come last. Null without points anywhere: then all work below a card counts.
export function countedGroups(
  input: Parameters<typeof countedInput>[0],
  items: Iterable<WorkItem>,
): WorkItem[][] | null {
  if (!input.units || input.units.level === null) return null;
  const { model, visible } = countedInput(input, items);
  return model.groups.map((g) => g.cells.flat().filter((it) => visible(it.id)));
}

// The counted items of one item: itself or those below it.
export function countedOf(profile: Profile, units: PaceUnits | undefined, subtree: readonly WorkItem[]): WorkItem[] {
  return units && units.level !== null ? levelItems(profile, subtree, units.level) : [];
}

// Why there is no estimate although work is open.
export interface NoEstimate {
  none: string;
}

function noEstimate(paces: readonly Pace[], unit: BurndownUnit, open: string): NoEstimate {
  const closed = paces.some((p) => p.closed > 0);
  const why = !paces.some((p) => p.finished > 0)
    ? 'there is no finished sprint'
    : unit === 'points' && closed
      ? 'only items without points were finished here in a finished sprint'
      : 'nothing was finished here in a finished sprint';
  return { none: `No estimate: ${why}. Open: ${open}.` };
}

// `items` are the counted ones, or all work below the cards when there is no counted level. Null when nothing is open.
export function forecast(
  items: readonly WorkItem[],
  columns: readonly MapColumn[],
  asOf: string,
  units?: PaceUnits,
): Forecast | NoEstimate | null {
  const counted = notRemoved(items);
  const own = units?.unit === 'count' || !counted.some(hasPoints) ? 'count' : 'points';
  const { unit, left, leftOut } = queueOf(own, openWork(counted, units));
  const pace = paceOf(counted, columns, asOf, unit, false);
  if (left <= 0) return null;
  if (pace.perSprint <= 0) return noEstimate([pace], unit, unitWords(unit).amount(left));
  const { perSprint } = pace;
  const sprints = Math.ceil(left / perSprint);
  return { perSprint, unit: unit === 'points' ? 'pts' : 'items', remaining: left, leftOut, sprints };
}

const amountOf = (w: WorkItem, unit: BurndownUnit): number => (unit === 'points' ? (w.points ?? 0) : 1);
const hasPoints = (w: WorkItem): boolean => (w.points ?? 0) > 0;
const notRemoved = (items: readonly WorkItem[]): WorkItem[] => items.filter((w) => w.state_category !== 'removed');

function openWork(
  items: readonly WorkItem[],
  units: PaceUnits | undefined,
  lent: (w: WorkItem) => boolean = () => false,
  perItem: number | null = null,
): OpenWork {
  const open = items.filter((w) => !isDone(w));
  const bare = open.filter((w) => !hasPoints(w) && !units?.external.has(w.item_type));
  return {
    points: open.reduce((n, w) => n + amountOf(w, 'points'), 0),
    items: open.length,
    unestimated: bare.length,
    borrowed: bare.filter(lent).length,
    perItem,
  };
}

interface Pace {
  perSprint: number;
  // How many sprints are over, and how many items were closed in them.
  finished: number;
  closed: number;
}

function paceOf(
  counted: readonly WorkItem[],
  columns: readonly MapColumn[],
  asOf: string,
  unit: BurndownUnit,
  dated: boolean,
): Pace {
  const sprints = columns.filter(
    (c) => c.path !== null && isFinished(c, asOf) && (!dated || (columnStart(c) !== null && columnEnd(c) !== null)),
  );
  if (sprints.length === 0) return { perSprint: 0, finished: 0, closed: 0 };
  const bounds = sprints.map((s) => ({
    start: columnStart(s) ?? -Infinity,
    end: columnEnd(s) as number,
  }));
  let closed = 0;
  let amount = 0;
  for (const w of counted) {
    if (w.state_category !== 'completed' || !w.closed) continue;
    const t = Date.parse(w.closed);
    if (Number.isNaN(t)) continue;
    if (!bounds.some((b) => t >= b.start && t < b.end)) continue;
    closed += 1;
    amount += amountOf(w, unit);
  }
  return { perSprint: amount / sprints.length, finished: sprints.length, closed };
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

export interface Borrower {
  team: string;
  remaining: number;
  unit: 'pts' | 'items';
  why: string;
  // How many of its items have no points and count as `perItem` each.
  assumed: number;
}

export interface TeamsForecast {
  unit: 'pts' | 'items';
  remaining: number;
  leftOut: number;
  end: number;
  extrapolated: boolean;
  parts: TeamPart[];
  // Teams without a pace of their own here, and the team whose pace they use.
  moved: Borrower[];
  lender: string;
  perItem: number | null;
  fallback: string;
}

function whyBorrow(pace: Pace, unit: BurndownUnit, enough: number): string | null {
  const n = pace.finished;
  if (n === 0) return 'no finished sprint with dates';
  if (n < enough) return `only ${plural(n, 'finished sprint')} with dates`;
  if (pace.perSprint > 0) return null;
  const what = unit === 'points' && pace.closed > 0 ? 'no points' : 'nothing';
  return `finished ${what} here in its ${plural(n, 'finished sprint')}`;
}

export function teamsForecast(
  items: readonly WorkItem[],
  teams: ForecastTeams,
  asOf: string,
  units?: PaceUnits,
): TeamsForecast | NoEstimate | null {
  const counted = notRemoved(items);
  if (counted.every(isDone)) return null;
  const pointed = counted.some(hasPoints);
  const ownUnit = (team: string): BurndownUnit =>
    pointed && (!units || unitOfTeam(units, team) === 'points') ? 'points' : 'count';
  const before = (id: number): string => teams.owner.get(id) ?? teams.fallback;
  const here = teams.teams.flatMap(({ team, iterations }) => {
    const own = counted.filter((w) => before(w.id) === team);
    if (own.length === 0 && team !== teams.fallback) return [];
    const columns = mapColumns([...iterations]);
    const pace = paceOf(own, columns, asOf, ownUnit(team), team !== teams.fallback);
    const why = whyBorrow(pace, ownUnit(team), team === teams.fallback ? 0 : MIN_SPRINTS);
    return [{ team, own, columns, pace, why }];
  });
  const estimateWith = (lender: string, borrowers: typeof here): TeamsForecast | 'no pace' | null => {
    const moving = new Set(borrowers.map((t) => t.team));
    const perItem = units ? perItemOf(units, lender) : null;
    const parts: TeamPart[] = [];
    let leftOut = 0;
    let lent: BurndownUnit = ownUnit(lender);
    for (const t of here) {
      if (moving.has(t.team)) continue;
      const lends = t.team === lender;
      const its = lends ? counted.filter((w) => before(w.id) === lender || moving.has(before(w.id))) : t.own;
      // openWork counts only the items without points as borrowed.
      const work = openWork(its, units, (w) => before(w.id) !== t.team, perItem);
      const queue = queueOf(ownUnit(t.team), work);
      if (lends) lent = queue.unit;
      leftOut += queue.leftOut;
      if (queue.left <= 0) continue;
      const pace = paceOf(its, t.columns, asOf, queue.unit, false);
      const sprints = pace.perSprint > 0 ? Math.ceil(queue.left / pace.perSprint) : 0;
      const last = futureSprints(t.columns, asOf, sprints).sprints[sprints - 1];
      if (!last) return 'no pace';
      parts.push({
        team: t.team,
        unit: queue.unit === 'points' ? 'pts' : 'items',
        remaining: queue.left,
        perSprint: pace.perSprint,
        sprints,
        end: last.end,
        extrapolated: last.extrapolated,
      });
    }
    // Open external dependencies alone leave nothing to estimate in points.
    if (parts.length === 0) return null;
    parts.sort((a, b) => Number(b.team === teams.fallback) - Number(a.team === teams.fallback));
    const latest = parts.reduce((a, b) => (b.end > a.end ? b : a));
    // Points only when every team has them; else the number of open items, external dependencies included.
    const unit = parts.every((p) => p.unit === 'pts') ? 'pts' : 'items';
    const moved = borrowers.flatMap(({ team, why, own }): Borrower[] => {
      const work = openWork(own, units);
      const assumed = lent === 'points' ? work.unestimated : 0;
      const remaining = lent === 'points' ? work.points + assumed * (perItem ?? 0) : work.items;
      return remaining > 0
        ? [{ team, remaining, unit: lent === 'points' ? 'pts' : 'items', why: why ?? '', assumed }]
        : [];
    });
    return {
      unit,
      remaining: unit === 'pts' ? parts.reduce((s, p) => s + p.remaining, 0) : openWork(counted, units).items,
      leftOut,
      end: latest.end,
      extrapolated: latest.extrapolated,
      parts,
      moved,
      lender,
      perItem,
      fallback: teams.fallback,
    };
  };

  // The default team lends its pace when it has one here, counting what the borrowers finished in its sprints; else the
  // team that finished the most here. A team with few sprints lends only when no other can.
  const others = here
    .filter((t) => t.team !== teams.fallback && t.pace.closed > 0)
    .sort((a, b) => Number(a.why !== null) - Number(b.why !== null) || b.pace.closed - a.pace.closed);
  for (const lender of [teams.fallback, ...others.map((t) => t.team)]) {
    const borrowers = here.filter((t) => t.team !== lender && t.why !== null);
    const f = estimateWith(lender, borrowers);
    if (f !== 'no pace') return f;
  }
  const open = here.flatMap((t) => {
    const n = t.own.filter((w) => !isDone(w)).length;
    return n > 0 ? [`${t.team} ${unitWords('count').amount(n)}`] : [];
  });
  return noEstimate(
    here.map((t) => paceOf(counted, t.columns, asOf, 'count', false)),
    ownUnit(teams.fallback),
    open.join(', '),
  );
}

export const borrowText = ({ team, remaining, unit, why }: Borrower, lender: string): string =>
  `${team} has ${why}; its ${estimateAmount(remaining, unit)} ${Math.round(remaining * 10) === 10 ? 'uses' : 'use'} ${lender}'s pace`;

function unitReason(units: PaceUnits, unit: 'pts' | 'items', parts: readonly TeamPart[] = []): string {
  if (units.unit !== 'points' || unit === 'pts') return unitWhy(units);
  const counting = units.teams.filter((t) => t.unit === 'count' && parts.some((p) => p.team === t.team));
  const changed = parts.some((p) => p.unit === 'items' && !counting.some((t) => t.team === p.team));
  return [
    ...counting.map((t) => `${t.team}: ${whyText(t)}`),
    ...(changed || counting.length === 0
      ? [
          "Estimated in items: none of this group's open work has points, or there is no average to use for another team's items without points.",
        ]
      : []),
  ].join('. ');
}

export function estimateWhy(
  units: PaceUnits,
  f: { unit: 'pts' | 'items'; leftOut: number } & Partial<Pick<TeamsForecast, 'parts' | 'moved' | 'lender'>>,
  level: string | null = null,
): string {
  const parts = [
    unitReason(units, f.unit, f.parts),
    ...(level ? [level] : []),
    ...(f.moved ?? []).map((m) => borrowText(m, f.lender ?? '')),
    ...(f.leftOut > 0 ? [leftOutText(f.leftOut)] : []),
  ];
  return parts.map((text, i) => (i < parts.length - 1 ? text.replace(/\.$/, '') : text)).join('. ');
}

export const estimateAmount = (n: number, unit: 'pts' | 'items'): string =>
  unitWords(unit === 'pts' ? 'points' : 'count').amount(Math.round(n * 10) / 10);

export const leftOutPart = (n: number): string => (n > 0 ? `; ${leftOutShort(n)}` : '');

export function teamsForecastText(f: TeamsForecast, asOf: string): string {
  const by = day(lastDay(f.end), time(asOf) ?? f.end);
  const sprints = (k: number): string => plural(k, 'sprint');
  const assumed = f.moved.reduce((n, m) => n + m.assumed, 0);
  const moved =
    f.moved.map((m) => `; ${m.team} uses ${f.lender}'s pace: ${m.why}`).join('') +
    (assumed > 0 && f.perItem !== null ? `; ${assumedText(assumed, f.perItem, f.lender)}` : '') +
    leftOutPart(f.leftOut);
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

export interface Estimate {
  short: string;
  // What makes the date less certain, in a few words.
  cautions: string[];
  detail: string;
}

export function estimateOf(
  items: readonly WorkItem[],
  columns: readonly MapColumn[],
  asOf: string,
  teams?: ForecastTeams,
  units?: PaceUnits,
): Estimate | null {
  const leftOut = (n: number): string[] => (n > 0 ? [`${plural(n, 'item')} left out`] : []);
  const none = (f: NoEstimate): Estimate => ({ short: 'No estimate', cautions: [], detail: f.none });
  const withWhy = (text: string, f: Parameters<typeof estimateWhy>[1]): string =>
    units ? `${text}. ${estimateWhy(units, f)}` : text;
  if (teams) {
    const f = teamsForecast(items, teams, asOf, units);
    if (!f) return null;
    if ('none' in f) return none(f);
    return {
      short: day(lastDay(f.end), time(asOf) ?? f.end),
      cautions: [...(f.moved.length > 0 ? ['borrowed pace'] : []), ...leftOut(f.leftOut)],
      detail: withWhy(teamsForecastText(f, asOf), f),
    };
  }
  const f = forecast(items, columns, asOf, units);
  if (!f) return null;
  if ('none' in f) return none(f);
  const short = `≈ ${plural(f.sprints, 'sprint')}`;
  const detail =
    `${short} left (${AVERAGE_METHOD_LABEL}: ${estimateAmount(f.remaining, f.unit)} remaining, ` +
    `avg ${estimateAmount(f.perSprint, f.unit)}/sprint${leftOutPart(f.leftOut)})`;
  return { short, cautions: leftOut(f.leftOut), detail: withWhy(detail, f) };
}
