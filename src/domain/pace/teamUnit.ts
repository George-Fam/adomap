import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { isShownCard, mapColumns, visibleLevels, type MapColumn } from '../mapModel';
import { columnEnd, DAY, isFinished, time } from '../sprints';
import { levelItems } from './points';
import { pointsAmount } from './stats';
import { forecastTeams, snapshotTeam } from './teamPace';
import type { BurndownUnit } from './unit';
import { USUAL_SPRINTS } from './usual';

export const POINTS_FROM = 80;
export const POINTS_UNTIL = 70;
export const MIN_CARDS = 10;
export const KEEP_CARDS = 5;
const CLOSED_WEEKS = 12;

export type TeamUnits = Readonly<{ [team in string]?: BurndownUnit }>;

export type UnitWhy =
  | { kind: 'chosen' }
  | { kind: 'no-field' }
  | { kind: 'no-points' }
  | { kind: 'few'; from: Looked; finished: number }
  | { kind: 'share'; from: Looked; pointed: number; finished: number };

export interface TeamUnit {
  team: string;
  unit: BurndownUnit;
  auto: BurndownUnit;
  why: UnitWhy;
  // Average points of a finished item, null without any. What an item without points counts for at this team's pace.
  perItem: number | null;
}

export interface PaceUnits {
  teams: TeamUnit[];
  unit: BurndownUnit;
  mixed: boolean;
  // The level where most items have points; only its items count. Null when no item has points.
  level: number | null;
  // Types that wait for somebody else: nobody estimates them, so they say nothing about points.
  external: ReadonlySet<string>;
}

export const teamKey = (team: string | undefined): string => team?.trim().toLowerCase() ?? '';

export function withTeamUnit(units: TeamUnits, team: string, unit: BurndownUnit | null): Record<string, BurndownUnit> {
  const rest = Object.entries(units).filter(([t]) => teamKey(t) !== teamKey(team));
  return Object.fromEntries([...rest, ...(unit ? [[team, unit]] : [])]) as Record<string, BurndownUnit>;
}

export function unitOfTeam(units: PaceUnits, team: string | undefined): BurndownUnit {
  return units.teams.find((t) => teamKey(t.team) === teamKey(team))?.unit ?? units.unit;
}

const hasPoints = (it: WorkItem): boolean => (it.points ?? 0) > 0;

function pointedLevel(profile: Profile, items: readonly WorkItem[]): number | null {
  if (!profile.fields.points) return null;
  let best: { level: number; n: number } | null = null;
  for (const level of visibleLevels(profile)) {
    const types = new Set(profile.levels[level]?.types ?? []);
    const n = items.filter((it) => types.has(it.item_type) && hasPoints(it)).length;
    if (n > (best?.n ?? 0)) best = { level, n };
  }
  return best?.level ?? null;
}

type Looked = 'sprints' | 'weeks' | 'all';

interface Tally {
  points: number;
  pointed: number;
  finished: number;
}

const WEEK = 7 * DAY;
// 1970-01-05, a Monday.
const MONDAY = 4 * DAY;

const tallyOf = (items: readonly WorkItem[]): Tally => ({
  points: items.reduce((n, it) => n + (it.points ?? 0), 0),
  pointed: items.filter(hasPoints).length,
  finished: items.length,
});

function decide(
  columns: readonly MapColumn[],
  items: readonly WorkItem[],
  asOf: string,
): Pick<TeamUnit, 'unit' | 'why' | 'perItem'> {
  const done = items.filter((it) => it.state_category === 'completed');
  const { from, steps, window } = periods(columns, done, asOf);
  let unit: BurndownUnit = 'count';
  let points = 0;
  let pointed = 0;
  let finished = 0;
  steps.forEach((s, k) => {
    const old = steps[k - window];
    points += s.points - (old?.points ?? 0);
    pointed += s.pointed - (old?.pointed ?? 0);
    finished += s.finished - (old?.finished ?? 0);
    const [cards, share] = unit === 'points' ? [KEEP_CARDS, POINTS_UNTIL] : [MIN_CARDS, POINTS_FROM];
    unit = finished >= cards && pointed * 100 >= share * finished ? 'points' : 'count';
  });
  const few = unit === 'count' && finished < MIN_CARDS;
  const perItem = points > 0 ? points / finished : null;
  return { unit, perItem, why: few ? { kind: 'few', from, finished } : { kind: 'share', from, pointed, finished } };
}

// Use finished sprints with dates first, then calendar weeks by completion date,
// then all completed items if none have completion dates. Prefer items in the team's
// own sprints; use all its items only if none in those sprints are completed,
// because a default team's area often covers the whole project.
function periods(
  columns: readonly MapColumn[],
  done: readonly WorkItem[],
  asOf: string,
): { from: Looked; steps: Tally[]; window: number } {
  const past = columns
    .filter((c) => c.path !== null && isFinished(c, asOf))
    .sort((a, b) => (columnEnd(a) ?? 0) - (columnEnd(b) ?? 0));
  if (past.length > 0) {
    const steps = past.map((c) => tallyOf(done.filter((it) => it.iteration === c.path)));
    return { from: 'sprints', steps, window: USUAL_SPRINTS };
  }
  const weekOf = (ms: number): number => Math.floor((ms - MONDAY) / WEEK);
  const weeks = new Map<number, WorkItem[]>();
  const paths = new Set(columns.map((c) => c.path));
  const inSprints = done.filter((it) => paths.has(it.iteration));
  const own = inSprints.length > 0 ? inSprints : done;
  for (const it of own) {
    const closed = time(it.closed);
    if (closed === null) continue;
    const week = weeks.get(weekOf(closed));
    if (week) week.push(it);
    else weeks.set(weekOf(closed), [it]);
  }
  if (weeks.size === 0) return { from: 'all', steps: [tallyOf(own)], window: 1 };
  // Count only whole weeks starting on Monday (UTC). Like sprint boundaries,
  // week boundaries limit unit changes, and UTC keeps the result the same on every host.
  const now = weekOf(time(asOf) ?? 0);
  const first = Math.min(now, ...weeks.keys());
  const steps = Array.from({ length: now - first }, (_, k) => tallyOf(weeks.get(first + k) ?? []));
  return { from: 'weeks', steps, window: CLOSED_WEEKS };
}

export interface OpenWork {
  points: number;
  items: number;
  unestimated: number;
  // `unestimated` leaves external dependencies out.
  // Items without points of the teams that use this pace, and what each counts for.
  borrowed: number;
  perItem: number | null;
}

export interface Queue {
  unit: BurndownUnit;
  left: number;
  leftOut: number;
}

// The one place that decides what the dates leave out: open items without points in work measured in points.
// Work measured in items leaves nothing out.
export const measured = (unit: BurndownUnit, open: Pick<OpenWork, 'points' | 'items' | 'unestimated'>): Queue =>
  unit === 'points' ? { unit, left: open.points, leftOut: open.unestimated } : { unit, left: open.items, leftOut: 0 };

// Simulation and Rollup share this measure for the work using one pace. A borrowed item without points counts as an
// average finished item of the lending team, so its own estimates stay in use. All is in items when no open work has
// points, or when there is no such average: points would leave that work out.
export function queueOf(own: BurndownUnit, open: OpenWork): Queue {
  const { points, items, unestimated, borrowed, perItem } = open;
  const hidden = (points === 0 && unestimated > 0) || (borrowed > 0 && perItem === null);
  if (own === 'count' || hidden) return measured('count', open);
  return measured('points', { items, points: points + borrowed * (perItem ?? 0), unestimated: unestimated - borrowed });
}

// The points a borrowed item without an estimate counts for: none when the lending team counts items.
export function perItemOf(units: PaceUnits | undefined, team: string): number | null {
  const lender = units?.teams.find((t) => teamKey(t.team) === teamKey(team));
  return lender?.unit === 'points' ? lender.perItem : null;
}

const itemCount = (n: number): string => `${n} ${n === 1 ? 'item' : 'items'}`;

export const leftOutText = (n: number): string =>
  `The forecast dates leave out ${itemCount(n)} without points. Estimate ${n === 1 ? 'it' : 'them'}, or choose Count for the team.`;
export const assumedText = (items: number, each: number, lender: string): string =>
  `${itemCount(items)} without points ${items === 1 ? 'counts' : 'count'} as ${pointsAmount(each)}${items === 1 ? '' : ' each'}, the average of ${lender}'s finished items`;
export const leftOutShort = (n: number): string => `estimate leaves out ${itemCount(n)} without points`;

export function paceUnits(snapshot: Snapshot, profile: Profile, asOf: string, chosen: TeamUnits = {}): PaceUnits {
  const external = new Set(profile.dependency_types);
  const shown = snapshot.items.filter(isShownCard(profile)).filter((it) => !external.has(it.item_type));
  const level = pointedLevel(profile, shown);
  const ft = forecastTeams(snapshot);
  if (level === null) {
    const why: UnitWhy = { kind: profile.fields.points === null ? 'no-field' : 'no-points' };
    return {
      teams: [{ team: snapshotTeam(snapshot) ?? '', unit: 'count', auto: 'count', why, perItem: null }],
      unit: 'count',
      mixed: false,
      level,
      external,
    };
  }
  const cards = levelItems(profile, shown, level);
  const unitFor = (team: string, columns: readonly MapColumn[], own: readonly WorkItem[]): TeamUnit => {
    const { unit: auto, why, perItem } = decide(columns, own, asOf);
    const byHand = Object.entries(chosen).find(([t]) => teamKey(t) === teamKey(team))?.[1];
    return byHand
      ? { team, unit: byHand, auto, why: { kind: 'chosen' }, perItem }
      : { team, unit: auto, auto, why, perItem };
  };
  if (!ft) {
    const only = unitFor(snapshotTeam(snapshot) ?? '', mapColumns(snapshot.iterations), cards);
    return { teams: [only], unit: only.unit, mixed: false, level, external };
  }
  const teams = ft.teams.flatMap(({ team, iterations }) => {
    const own = cards.filter((it) => (ft.owner.get(it.id) ?? ft.fallback) === team);
    return own.length > 0 ? [unitFor(team, mapColumns(iterations), own)] : [];
  });
  teams.sort((a, b) => Number(b.team === ft.fallback) - Number(a.team === ft.fallback));
  // Too few finished cards establish no unit: one small team must not switch every chart to count.
  // Include it when open work has no points, or a points chart would hide that work.
  const open = cards.filter((it) => it.state_category !== 'completed' && it.state_category !== 'removed');
  const noOpenPoints = open.length > 0 && !open.some(hasPoints);
  const sure = teams.filter((t) => t.why.kind !== 'few' || noOpenPoints);
  const voices = new Set((sure.length > 0 ? sure : teams).map((t) => t.unit));
  return { teams, unit: voices.has('count') ? 'count' : 'points', mixed: voices.size > 1, level, external };
}

export function whyText({ unit, why }: Pick<TeamUnit, 'unit' | 'why'>): string {
  switch (why.kind) {
    case 'chosen':
      return 'Chosen for this team';
    case 'no-field':
      return 'Automatic: no points field in the profile';
    case 'no-points':
      return 'Automatic: no cards in the project have points';
    case 'few':
      return fewText(why.from, why.finished);
    case 'share': {
      const pct = Math.floor((why.pointed * 100) / why.finished);
      const near =
        pct < POINTS_UNTIL || pct >= POINTS_FROM
          ? ''
          : unit === 'points'
            ? `. Stay in points until below ${POINTS_UNTIL}%`
            : `. Points start at ${POINTS_FROM}%`;
      return `${shareText(why.from, pct, why.finished)}${near}`;
    }
  }
}

function fewText(from: Looked, finished: number): string {
  const few = `Automatic: ${finished} finished ${finished === 1 ? 'card' : 'cards'}, ${MIN_CARDS} needed to use points.`;
  if (from === 'weeks') return `${few} Last ${CLOSED_WEEKS} whole weeks; no finished sprint has dates`;
  if (from === 'all') return `${few} All finished cards; no sprint or card completion dates`;
  return `${few} Last ${USUAL_SPRINTS} finished sprints`;
}

function shareText(from: Looked, pct: number, finished: number): string {
  if (from === 'weeks')
    return `Automatic: ${pct}% of ${finished} finished cards have points. Last ${CLOSED_WEEKS} whole weeks; no finished sprint has dates`;
  if (from === 'all')
    return `Automatic: ${pct}% of ${finished} finished cards have points. All finished cards; no sprint or card completion dates`;
  return `Automatic: ${pct}% of the last ${finished} finished cards have points`;
}

export const unitWhy = (units: PaceUnits): string => {
  const only = units.teams.length === 1 ? units.teams[0] : undefined;
  return only ? whyText(only) : projectWhyText(units);
};

function projectWhyText({ teams, unit, mixed }: PaceUnits): string {
  if (mixed) return 'The teams do not use the same unit. The forecast still combines them by date.';
  if (teams.length > 0 && teams.every((t) => t.why.kind === 'few'))
    return 'No team has enough finished cards to assess points use, so the project uses count.';
  const few = teams.filter((t) => t.why.kind === 'few' && t.unit !== unit).map((t) => t.team);
  return `All teams with enough finished cards use ${unit}.${few.length > 0 ? ` Excluded from this choice (too few finished cards): ${few.join(', ')}.` : ''}`;
}
