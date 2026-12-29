import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { teamSprints, type TeamSprints } from '../../domain/currentSprint';
import { dueCheck } from '../../domain/due';
import { visibleLevels, type MapColumn } from '../../domain/mapModel';
import { itemShare, sharePart, type ShareScope } from '../../domain/pace/progress';
import type { PaceUnits } from '../../domain/pace/teamUnit';
import {
  calendarDays,
  columnEnd,
  columnStart,
  hasDates,
  currentIndex,
  isFinished,
  localDayEnd,
  time,
} from '../../domain/sprints';
import {
  cardRows,
  childrenIndex,
  daysSince,
  descendantsIn,
  isBlocked,
  isDependencyItem,
  isDone,
  isInProgress,
  isLate,
  tellsBlocked,
  type CardRow,
} from '../../domain/workspace';
import type { ViewContext } from '../contract';
import { plural } from '../shared/format';

export const DEFAULT_STALE_DAYS = 14;

export interface AttentionInput {
  // Keep lists within the team in scope; loaded retains other teams for checks below an item,
  // because its children can belong to another team.
  items: readonly WorkItem[];
  loaded: readonly WorkItem[];
  cards: ReadonlyArray<{ item: WorkItem; column: number; grouped: boolean }>;
  columns: readonly MapColumn[];
  // The sprints of an item's own team: in a whole project, each team has its own current sprint.
  sprintsOf: TeamSprints;
  // Sprint dates by path, including other teams' sprints that have no map column.
  sprints: ReadonlyMap<string, MapColumn>;
  profile: Profile;
  asOf: string;
  ready: ReadonlySet<number>;
  staleDays: number;
  units?: PaceUnits;
  isOwn: (it: WorkItem) => boolean;
}

type Sources = Pick<
  ViewContext,
  'model' | 'profile' | 'byId' | 'ready' | 'isOwn' | 'asOf' | 'sprints' | 'forecastTeams' | 'units'
>;

export function attentionInput(ctx: Sources, staleDays: number): AttentionInput {
  const loaded = [...ctx.byId.values()];
  const { groupLevel, cardLevel } = ctx.model;
  const top = cardLevel === visibleLevels(ctx.profile)[0];
  const underParent = (r: CardRow): boolean =>
    groupLevel === cardLevel ? top || r.item.parent !== null : r.group !== null;
  const own = cardRows(ctx.model).filter((r) => ctx.isOwn(r.item));
  return {
    items: loaded.filter(ctx.isOwn),
    loaded,
    cards: own.map((r) => ({ item: r.item, column: r.column, grouped: underParent(r) })),
    columns: ctx.model.columns,
    sprintsOf: teamSprints(ctx),
    sprints: ctx.sprints,
    profile: ctx.profile,
    asOf: ctx.asOf,
    ready: ctx.ready,
    staleDays,
    units: ctx.units,
    isOwn: ctx.isOwn,
  };
}

export interface Hit {
  id: number;
  detail: string;
  card: boolean;
  // Sort key for a single filter in the Attention view.
  amount?: number;
}

export type RuleKey =
  | 'stale'
  | 'notStarted'
  | 'late'
  | 'carryOver'
  | 'doneLate'
  | 'noEstimate'
  | 'noOwner'
  | 'orphan'
  | 'mismatch'
  | 'lateTarget'
  | 'blockedNoReason'
  | 'next'
  | 'nearlyDone';

export interface RuleResult {
  key: RuleKey;
  title: string;
  hits: Hit[];
  off: string | null;
}

export function nextColumn(columns: readonly MapColumn[], asOf: string): number {
  const now = Date.parse(asOf);
  let best = -1;
  columns.forEach((c, i) => {
    const s = columnStart(c);
    if (hasDates(c) && s !== null && s > now && (best < 0 || s < (columnStart(columns[best] as MapColumn) as number)))
      best = i;
  });
  return best;
}

export function ruleStale(inp: AttentionInput): Hit[] {
  const out: Array<Hit & { amount: number }> = [];
  for (const it of inp.items) {
    if (!isInProgress(it)) continue;
    const d = daysSince(it.changed, inp.asOf);
    if (d !== null && d >= inp.staleDays) out.push({ id: it.id, detail: `${d} days`, card: false, amount: d });
  }
  return out.sort((a, b) => b.amount - a.amount);
}

// Looks a team's sprints up once: a list can have thousands of items.
function perTeam<T>(inp: AttentionInput, make: (columns: readonly MapColumn[]) => T): (it: WorkItem) => T {
  const known = new Map<readonly MapColumn[], T>();
  return (it) => {
    const columns = inp.sprintsOf(it.id);
    if (!known.has(columns)) known.set(columns, make(columns));
    return known.get(columns) as T;
  };
}

export function ruleNotStarted(inp: AttentionInput): Hit[] {
  const currentOf = perTeam(inp, (columns) => columns[currentIndex(columns, inp.asOf)]);
  return inp.cards.flatMap(({ item }) => {
    const current = currentOf(item);
    if (!current || item.iteration !== current.path || item.state_category !== 'proposed') return [];
    return [{ id: item.id, detail: `still ${item.state} in ${current.name}`, card: true }];
  });
}

export function ruleCarryOver(inp: AttentionInput): Hit[] {
  const out: Hit[] = [];
  for (const it of inp.items) {
    if (isDone(it)) continue;
    const col = inp.sprints.get(it.iteration);
    if (col && isFinished(col, inp.asOf)) out.push({ id: it.id, detail: `left in ${col.name}`, card: false });
  }
  return out;
}

export function ruleDoneLate(inp: AttentionInput): Hit[] {
  const now = Date.parse(inp.asOf);
  // The current sprint and the one before it; between two sprints, the last two.
  const recentOf = perTeam(inp, (columns) => {
    const current = columns[currentIndex(columns, inp.asOf)];
    const until = current ? (columnStart(current) as number) : now;
    return columns
      .filter((c) => hasDates(c) && (columnStart(c) as number) <= until)
      .sort((a, b) => (time(a.finish) as number) - (time(b.finish) as number))
      .slice(-2);
  });
  const out: Hit[] = [];
  for (const it of inp.items) {
    if (it.state_category !== 'completed') continue;
    const col = recentOf(it).find((c) => c.path === it.iteration);
    const closed = time(it.closed);
    const end = col ? columnEnd(col) : null;
    if (col && closed !== null && end !== null && closed >= end) {
      const days = calendarDays(end - 1, closed);
      out.push({ id: it.id, detail: `closed ${plural(days, 'day')} after ${col.name}`, card: false, amount: days });
    }
  }
  return out;
}

export function ruleNoEstimate(inp: AttentionInput): Hit[] {
  const below = childrenIndex(inp.loaded);
  const estimatedBelow = (it: WorkItem): boolean =>
    descendantsIn(it.id, below).some((k) => k.points !== null && k.state_category !== 'removed');
  return inp.cards
    .filter((c) => !isDone(c.item) && c.item.points === null && !isDependencyItem(c.item, inp.profile))
    .filter((c) => !estimatedBelow(c.item))
    .map((c) => ({ id: c.item.id, detail: 'no points', card: true }));
}

export function ruleNoOwner(inp: AttentionInput): Hit[] {
  const soonOf = perTeam(inp, (columns) =>
    [currentIndex(columns, inp.asOf), nextColumn(columns, inp.asOf)].flatMap((i) => columns[i] ?? []),
  );
  return inp.cards.flatMap(({ item }) => {
    if (isDone(item) || item.assignee) return [];
    const sprint = soonOf(item).find((c) => c.path === item.iteration);
    return sprint ? [{ id: item.id, detail: `unassigned in ${sprint.name}`, card: true }] : [];
  });
}

export function ruleOrphan(inp: AttentionInput): Hit[] {
  return inp.cards
    .filter((c) => !c.grouped && c.item.state_category !== 'removed')
    .map((c) => ({ id: c.item.id, detail: c.item.parent === null ? 'no parent' : 'not under a group', card: true }));
}

export function ruleMismatch(inp: AttentionInput): Hit[] {
  const out: Hit[] = [];
  const below = childrenIndex(inp.loaded);
  for (const it of inp.items) {
    const kids = descendantsIn(it.id, below).filter((k) => k.state_category !== 'removed');
    if (kids.length === 0) continue;
    const open = kids.filter((k) => !isDone(k)).length;
    if (isDone(it) && open > 0) {
      out.push({
        id: it.id,
        detail: `${it.state_category === 'removed' ? 'removed' : 'done'} with ${open} open below`,
        card: false,
        amount: open,
      });
    } else if (it.state_category === 'proposed' && open === 0) {
      out.push({ id: it.id, detail: `not started, all ${kids.length} below done`, card: false });
    }
  }
  return out;
}

export function ruleLate(inp: AttentionInput): Array<Hit & { amount: number }> {
  return inp.items
    .flatMap((it) => {
      const { late } = dueCheck(it, inp.sprints, inp.asOf);
      if (!late) return [];
      const ago = `${plural(late.days, 'day')} ago`;
      const detail = late.sprint === null ? `target passed ${ago}` : `${late.sprint} ended ${ago}`;
      return [{ id: it.id, detail, card: false, amount: late.days }];
    })
    .sort((a, b) => b.amount - a.amount || a.id - b.id);
}

// Open items with no date to judge by: not late, and not on time either.
export function undatedItems(inp: AttentionInput): number[] {
  return inp.items.filter((it) => !dueCheck(it, inp.sprints, inp.asOf).known).map((it) => it.id);
}

export function lateOff(inp: AttentionInput): string | null {
  const dated = [...inp.sprints.values()].some((c) => columnEnd(c) !== null);
  return inp.profile.fields.target_date || dated ? null : 'target date or sprint dates';
}

export function ruleLateTarget(inp: AttentionInput): Hit[] {
  const out: Hit[] = [];
  for (const it of inp.items) {
    const end = localDayEnd(it.target);
    if (end === null || !isLate(it, inp.asOf)) continue;
    // Whole calendar days since the target day: 1 on the day after it.
    const d = calendarDays(end - 1, Date.parse(inp.asOf));
    out.push({ id: it.id, detail: `target passed ${plural(d, 'day')} ago`, card: false });
  }
  return out;
}

export function ruleBlockedNoReason(inp: AttentionInput): Hit[] {
  return inp.items
    .filter((it) => !isDone(it) && isBlocked(it, inp.profile) && !(it.blocked_reason ?? '').trim())
    .map((it) => ({ id: it.id, detail: `${it.state}, no reason`, card: false }));
}

export function ruleNext(inp: AttentionInput, limit = 10): Hit[] {
  const rank = (n: number | null): number => n ?? Number.POSITIVE_INFINITY;
  // With one team chosen, a sprint of another team has no column.
  const planned = (c: AttentionInput['cards'][number]): boolean => {
    const sprint = inp.sprints.get(c.item.iteration);
    return inp.columns[c.column]?.path != null || (sprint !== undefined && hasDates(sprint));
  };
  return inp.cards
    .filter((c) => !isDone(c.item) && inp.ready.has(c.item.id) && !planned(c))
    .map((c) => c.item)
    .sort((a, b) => rank(a.rank) - rank(b.rank) || rank(a.priority) - rank(b.priority) || a.id - b.id)
    .slice(0, limit)
    .map((it) => ({
      id: it.id,
      detail: it.priority === null ? 'ready' : `ready, priority ${it.priority}`,
      card: true,
    }));
}

const NEARLY_DONE = 80;

export interface Progress {
  pct: number;
  left: WorkItem[];
}

// The same share as in Rollup and Roadmap. Keeps only leaf open descendants so open intermediate parents are not listed with their children.
export function progress(it: WorkItem, kids: ReadonlyMap<number, WorkItem[]>, scope: ShareScope): Progress | null {
  const below = descendantsIn(it.id, kids);
  const share = itemShare(it, below, scope);
  if (below.length === 0 || share.total === 0) return null;
  const open = below.filter((k) => !isDone(k));
  const around = new Set(open.map((k) => k.parent));
  const left = open.filter((k) => !around.has(k.id)).sort((a, b) => a.id - b.id);
  return { pct: sharePart(share), left };
}

// Nearly done checks every visible level above the lowest one, regardless of which level carries points
// (points can sit on higher levels only).
function groupTypes(profile: Profile): Set<string> {
  return new Set(
    visibleLevels(profile)
      .slice(0, -1)
      .flatMap((i) => profile.levels[i]?.types ?? []),
  );
}

// Cap at 99% while open work remains so rounding never reports 100% prematurely.
export function percent({ pct, left }: Progress): number {
  const rounded = Math.round(pct * 100);
  return left.length > 0 ? Math.min(99, rounded) : rounded;
}

export function ruleNearlyDone(inp: AttentionInput): Hit[] {
  const types = groupTypes(inp.profile);
  const kids = childrenIndex(inp.loaded);
  const points = (p: Progress): number => p.left.reduce((n, k) => n + (k.points ?? 0), 0);
  return inp.items
    .flatMap((it) => {
      if (isDone(it) || !types.has(it.item_type)) return [];
      const p = progress(it, kids, inp);
      return p && percent(p) >= NEARLY_DONE ? [{ it, p }] : [];
    })
    .sort((a, b) => a.p.left.length - b.p.left.length || points(a.p) - points(b.p) || a.it.id - b.it.id)
    .map(({ it, p }) => ({
      id: it.id,
      detail: `${percent(p)}% done, ${plural(p.left.length, 'open item')} left`,
      card: false,
    }));
}

export function runRules(inp: AttentionInput): RuleResult[] {
  const f = inp.profile.fields;
  const dated = inp.columns.some(hasDates);
  const defs: Array<[RuleKey, string, string | null, (i: AttentionInput) => Hit[]]> = [
    ['stale', 'Stale', f.changed_date ? null : 'changed date', ruleStale],
    ['notStarted', 'Not started in the current sprint', dated ? null : 'sprint dates', ruleNotStarted],
    ['carryOver', 'Carry-over from past sprints', dated ? null : 'sprint dates', ruleCarryOver],
    ['doneLate', 'Done late', !f.closed_date ? 'closed date' : dated ? null : 'sprint dates', ruleDoneLate],
    ['noEstimate', 'Missing estimate', f.points ? null : 'points', ruleNoEstimate],
    ['noOwner', 'Missing assignee', dated ? null : 'sprint dates', ruleNoOwner],
    ['orphan', 'Orphans', null, ruleOrphan],
    ['mismatch', 'Parent and child disagree', null, ruleMismatch],
    ['lateTarget', 'Late target', f.target_date ? null : 'target date', ruleLateTarget],
    ['late', 'Late', lateOff(inp), ruleLate],
    [
      'blockedNoReason',
      'Blocked without a reason',
      f.blocked_reason && tellsBlocked(inp.profile) ? null : 'blocked reason or blocked states',
      ruleBlockedNoReason,
    ],
    ['next', "What's next", null, (i) => ruleNext(i)],
    ['nearlyDone', 'Nearly done', null, ruleNearlyDone],
  ];
  return defs.map(([key, title, off, run]) => ({ key, title, off, hits: off === null ? run(inp) : [] }));
}
