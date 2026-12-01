import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { MapColumn } from '../../domain/mapModel';
import { daysSince, descendants, isBlocked, isDone, isInProgress } from '../../domain/workspace';

/** What the rules need, free of the DOM and of the map model. */
export interface AttentionInput {
  /** Every item, any level. */
  items: readonly WorkItem[];
  /** Card-level items with the index of their column and whether they sit under a group. */
  cards: ReadonlyArray<{ item: WorkItem; column: number; grouped: boolean }>;
  columns: readonly MapColumn[];
  profile: Profile;
  asOf: string;
  /** Card ids with no open predecessor. */
  ready: ReadonlySet<number>;
  /** Days without change for the stale rule. */
  staleDays: number;
}

export interface Hit {
  id: number;
  detail: string;
  /** True for card-level items: only those obey the workspace filters. */
  card: boolean;
}

export type RuleKey =
  | 'stale'
  | 'notStarted'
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
  /** Why the rule did not run; null when it did. */
  off: string | null;
}

const time = (iso: string | null): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};

const hasDates = (c: MapColumn): boolean => c.path !== null && time(c.start) !== null && time(c.finish) !== null;

/** Column index of an iteration path, or -1. */
function columnOf(it: WorkItem, columns: readonly MapColumn[]): number {
  return it.iteration === '' ? -1 : columns.findIndex((c) => c.path === it.iteration);
}

/** Index of the sprint that contains `asOf`, or -1. */
export function currentColumn(columns: readonly MapColumn[], asOf: string): number {
  const now = Date.parse(asOf);
  return columns.findIndex((c) => {
    const s = time(c.start);
    const f = time(c.finish);
    return hasDates(c) && s !== null && f !== null && s <= now && now < f;
  });
}

/** Index of the first sprint that starts after `asOf`, or -1. */
export function nextColumn(columns: readonly MapColumn[], asOf: string): number {
  const now = Date.parse(asOf);
  let best = -1;
  columns.forEach((c, i) => {
    const s = time(c.start);
    if (hasDates(c) && s !== null && s > now && (best < 0 || s < (time(columns[best]?.start ?? null) as number)))
      best = i;
  });
  return best;
}

export function ruleStale(inp: AttentionInput): Hit[] {
  const out: Array<Hit & { days: number }> = [];
  for (const it of inp.items) {
    if (!isInProgress(it)) continue;
    const d = daysSince(it.changed, inp.asOf);
    if (d !== null && d >= inp.staleDays) out.push({ id: it.id, detail: `${d} days`, card: false, days: d });
  }
  return out.sort((a, b) => b.days - a.days).map(({ days: _d, ...h }) => h);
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
  const now = Date.parse(inp.asOf);
  const out: Hit[] = [];
  for (const it of inp.items) {
    if (isDone(it)) continue;
    const col = inp.columns[columnOf(it, inp.columns)];
    const f = col ? time(col.finish) : null;
    if (col && f !== null && f < now) out.push({ id: it.id, detail: `left in ${col.name}`, card: false });
  }
  return out;
}

/** Closed after the end of its sprint, in the last two sprints that have started. */
export function ruleDoneLate(inp: AttentionInput): Hit[] {
  const now = Date.parse(inp.asOf);
  const recent = inp.columns
    .filter((c) => hasDates(c) && (time(c.start) as number) <= now)
    .sort((a, b) => (time(a.finish) as number) - (time(b.finish) as number))
    .slice(-2);
  const out: Hit[] = [];
  for (const it of inp.items) {
    if (it.state_category !== 'completed') continue;
    const col = recent.find((c) => c.path === it.iteration);
    const closed = time(it.closed);
    const f = col ? time(col.finish) : null;
    if (col && closed !== null && f !== null && closed > f) {
      const days = Math.max(1, Math.floor((closed - f) / 86_400_000));
      out.push({ id: it.id, detail: `closed ${days} day${days === 1 ? '' : 's'} after ${col.name}`, card: false });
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
  for (const it of inp.items) {
    const kids = descendants(it.id, inp.items).filter((k) => k.state_category !== 'removed');
    if (kids.length === 0) continue;
    const open = kids.filter((k) => !isDone(k)).length;
    if (isDone(it) && open > 0) {
      out.push({
        id: it.id,
        detail: `${it.state_category === 'removed' ? 'removed' : 'done'} with ${open} open below`,
        card: false,
      });
    } else if (it.state_category === 'proposed' && open === 0) {
      out.push({ id: it.id, detail: `not started, all ${kids.length} below done`, card: false });
    }
  }
  return out;
}

export function ruleLateTarget(inp: AttentionInput): Hit[] {
  const out: Hit[] = [];
  for (const it of inp.items) {
    const d = isDone(it) ? null : daysSince(it.target, inp.asOf);
    if (d !== null && d > 0) out.push({ id: it.id, detail: `target passed ${d} days ago`, card: false });
  }
  return out;
}

export function ruleBlockedNoReason(inp: AttentionInput): Hit[] {
  return inp.items
    .filter((it) => !isDone(it) && isBlocked(it, inp.profile) && !(it.blocked_reason ?? '').trim())
    .map((it) => ({ id: it.id, detail: `${it.state}, no reason`, card: false }));
}

/** Open, ready cards not planned in a sprint, best first. */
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

/** Runs every rule. A rule whose data is absent comes back with `off` set and no hits. */
export function runRules(inp: AttentionInput): RuleResult[] {
  const f = inp.profile.fields;
  const dated = inp.columns.some(hasDates);
  const defs: Array<[RuleKey, string, string | null, (i: AttentionInput) => Hit[]]> = [
    ['stale', 'Stale', f.changed_date ? null : 'changed date', ruleStale],
    ['notStarted', 'Not started in the current sprint', dated ? null : 'sprint dates', ruleNotStarted],
    ['carryOver', 'Carry-over from past sprints', dated ? null : 'sprint dates', ruleCarryOver],
    ['doneLate', 'Done late', !f.closed_date ? 'closed date' : dated ? null : 'sprint dates', ruleDoneLate],
    ['noEstimate', 'Missing estimate', f.points ? null : 'points', ruleNoEstimate],
    ['noOwner', 'Missing owner', dated ? null : 'sprint dates', ruleNoOwner],
    ['orphan', 'Orphans', null, ruleOrphan],
    ['mismatch', 'Parent and child disagree', null, ruleMismatch],
    ['lateTarget', 'Late target', f.target_date ? null : 'target date', ruleLateTarget],
    [
      'blockedNoReason',
      'Blocked without a reason',
      f.blocked_reason && inp.profile.blocked_states.length > 0 ? null : 'blocked reason or blocked states',
      ruleBlockedNoReason,
    ],
    ['next', "What's next", null, (i) => ruleNext(i)],
  ];
  return defs.map(([key, title, off, run]) => ({ key, title, off, hits: off === null ? run(inp) : [] }));
}
