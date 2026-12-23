import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { dueCheck } from '../../domain/due';
import { columnIndex, type MapColumn } from '../../domain/mapModel';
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
  isDone,
  isInProgress,
  isLate,
  tellsBlocked,
} from '../../domain/workspace';
import type { ViewContext } from '../contract';
import { plural } from '../shared/format';

export const DEFAULT_STALE_DAYS = 14;

export interface AttentionInput {
  items: readonly WorkItem[];
  cards: ReadonlyArray<{ item: WorkItem; column: number; grouped: boolean }>;
  columns: readonly MapColumn[];
  // The dates of every known sprint by path, also those of other teams, which are no column.
  sprints: ReadonlyMap<string, MapColumn>;
  profile: Profile;
  asOf: string;
  ready: ReadonlySet<number>;
  staleDays: number;
}

type Sources = Pick<ViewContext, 'model' | 'profile' | 'byId' | 'ready' | 'asOf' | 'sprints'>;

export function attentionInput(ctx: Sources, staleDays: number): AttentionInput {
  return {
    items: [...ctx.byId.values()],
    cards: cardRows(ctx.model).map((r) => ({ item: r.item, column: r.column, grouped: r.group !== null })),
    columns: ctx.model.columns,
    sprints: ctx.sprints,
    profile: ctx.profile,
    asOf: ctx.asOf,
    ready: ctx.ready,
    staleDays,
  };
}

export interface Hit {
  id: number;
  detail: string;
  card: boolean;
  // What the Attention view sorts a filter by.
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
  | 'next';

export interface RuleResult {
  key: RuleKey;
  title: string;
  hits: Hit[];
  off: string | null;
}

export function currentColumn(columns: readonly MapColumn[], asOf: string): number {
  return currentIndex(columns, asOf);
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

export function ruleNotStarted(inp: AttentionInput): Hit[] {
  const cur = currentColumn(inp.columns, inp.asOf);
  if (cur < 0) return [];
  return inp.cards
    .filter((c) => c.column === cur && c.item.state_category === 'proposed')
    .map((c) => ({
      id: c.item.id,
      detail: `still ${c.item.state} in ${inp.columns[cur]?.name ?? 'sprint'}`,
      card: true,
    }));
}

export function ruleCarryOver(inp: AttentionInput): Hit[] {
  const index = columnIndex(inp.columns);
  const out: Hit[] = [];
  for (const it of inp.items) {
    if (isDone(it)) continue;
    const col = inp.columns[index.get(it.iteration) ?? -1];
    if (col && isFinished(col, inp.asOf)) out.push({ id: it.id, detail: `left in ${col.name}`, card: false });
  }
  return out;
}

export function ruleDoneLate(inp: AttentionInput): Hit[] {
  const now = Date.parse(inp.asOf);
  const recent = inp.columns
    .filter((c) => hasDates(c) && (columnStart(c) as number) <= now)
    .sort((a, b) => (time(a.finish) as number) - (time(b.finish) as number))
    .slice(-2);
  const out: Hit[] = [];
  for (const it of inp.items) {
    if (it.state_category !== 'completed') continue;
    const col = recent.find((c) => c.path === it.iteration);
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
  return inp.cards
    .filter((c) => !isDone(c.item) && c.item.points === null)
    .map((c) => ({ id: c.item.id, detail: 'no points', card: true }));
}

export function ruleNoOwner(inp: AttentionInput): Hit[] {
  const cur = currentColumn(inp.columns, inp.asOf);
  const next = nextColumn(inp.columns, inp.asOf);
  return inp.cards
    .filter((c) => !isDone(c.item) && !c.item.assignee && (c.column === cur || c.column === next) && c.column >= 0)
    .map((c) => ({ id: c.item.id, detail: `unassigned in ${inp.columns[c.column]?.name ?? 'sprint'}`, card: true }));
}

export function ruleOrphan(inp: AttentionInput): Hit[] {
  return inp.cards
    .filter((c) => !c.grouped && c.item.state_category !== 'removed')
    .map((c) => ({ id: c.item.id, detail: c.item.parent === null ? 'no parent' : 'not under a group', card: true }));
}

export function ruleMismatch(inp: AttentionInput): Hit[] {
  const out: Hit[] = [];
  const below = childrenIndex(inp.items);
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
  return inp.cards
    .filter((c) => !isDone(c.item) && inp.ready.has(c.item.id) && inp.columns[c.column]?.path == null)
    .map((c) => c.item)
    .sort((a, b) => rank(a.rank) - rank(b.rank) || rank(a.priority) - rank(b.priority) || a.id - b.id)
    .slice(0, limit)
    .map((it) => ({
      id: it.id,
      detail: it.priority === null ? 'ready' : `ready, priority ${it.priority}`,
      card: true,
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
  ];
  return defs.map(([key, title, off, run]) => ({ key, title, off, hits: off === null ? run(inp) : [] }));
}
