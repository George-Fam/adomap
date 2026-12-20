import type { Profile } from '../api/generated/Profile';
import type { WorkItem } from '../api/generated/WorkItem';
import type { MapModel } from './mapModel';
import { localDayEnd } from './sprints';

export type ViewMode =
  'overview' | 'rollup' | 'roadmap' | 'waves' | 'map' | 'table' | 'blockers' | 'attention' | 'sprint';

/** A set of views shown together in the toolbar under a muted caption. */
export interface ViewGroup {
  id: 'progress' | 'plan' | 'act' | 'items';
  caption: string;
  /** Member views in tab order, with their labels. */
  views: ReadonlyArray<readonly [ViewMode, string]>;
}

/** The toolbar's view groups, in order. Every view is in exactly one. */
export const VIEW_GROUPS: readonly ViewGroup[] = [
  {
    id: 'progress',
    caption: 'Progress',
    views: [
      ['overview', 'Overview'],
      ['sprint', 'Sprint'],
      ['rollup', 'Rollup'],
    ],
  },
  {
    id: 'plan',
    caption: 'Plan',
    views: [
      ['roadmap', 'Roadmap'],
      ['map', 'Map'],
      ['waves', 'Waves'],
    ],
  },
  {
    id: 'act',
    caption: 'Act',
    views: [
      ['attention', 'Attention'],
      ['blockers', 'Blockers'],
    ],
  },
  { id: 'items', caption: 'Items', views: [['table', 'Table']] },
];

/** Tab order and labels: the groups' views, in order. */
export const VIEWS: ReadonlyArray<readonly [ViewMode, string]> = VIEW_GROUPS.flatMap((g) => g.views);

/** The view shown for a new user and on the first open of a project. */
export const DEFAULT_VIEW: ViewMode = 'overview';

/** `value` when it names a view, else undefined (for values read from storage). */
export function viewMode(value: unknown): ViewMode | undefined {
  return VIEWS.find(([v]) => v === value)?.[0];
}

export type StatusFilter = 'all' | 'open' | 'done';

/** What the user chose to narrow the cards shown. Applies to the map and the table alike. */
export interface Filters {
  query: string;
  status: StatusFilter;
  /** Only cards with no open predecessor. */
  readyOnly: boolean;
  /** Priority value, or null for any. */
  priority: number | null;
}

export const noFilters: Filters = { query: '', status: 'all', readyOnly: false, priority: null };

export function isDone(it: Pick<WorkItem, 'state_category'>): boolean {
  return it.state_category === 'completed' || it.state_category === 'removed';
}

export function isInProgress(it: Pick<WorkItem, 'state_category'>): boolean {
  return it.state_category === 'in_progress' || it.state_category === 'resolved';
}

/** One card with where the map put it. */
export interface CardRow {
  item: WorkItem;
  group: WorkItem | null;
  /** Index into `MapModel.columns`. */
  column: number;
}

/** Every card of the model, row by row and column by column. */
export function cardRows(model: MapModel): CardRow[] {
  const out: CardRow[] = [];
  for (const g of model.groups) {
    g.cells.forEach((cell, column) => {
      for (const item of cell) out.push({ item, group: g.item, column });
    });
  }
  return out;
}

/** Direct predecessors and successors of each card, from the rolled-up edges. */
export interface Links {
  before: Map<number, number[]>;
  after: Map<number, number[]>;
}

export function links(model: MapModel): Links {
  return linksOf(model.edges);
}

/** `links` from bare `[predecessor, successor]` pairs. */
export function linksOf(edges: ReadonlyArray<readonly [number, number]>): Links {
  const before = new Map<number, number[]>();
  const after = new Map<number, number[]>();
  for (const [p, s] of edges) {
    after.set(p, [...(after.get(p) ?? []), s]);
    before.set(s, [...(before.get(s) ?? []), p]);
  }
  return { before, after };
}

/** True when no direct predecessor is still open. */
export function isReady(id: number, l: Links, byId: Map<number, WorkItem>): boolean {
  return (l.before.get(id) ?? []).every((p) => {
    const it = byId.get(p);
    return !it || isDone(it);
  });
}

export function matchesFilters(it: WorkItem, f: Filters, ready: boolean): boolean {
  if (f.status === 'open' && isDone(it)) return false;
  if (f.status === 'done' && !isDone(it)) return false;
  if (f.readyOnly && (isDone(it) || !ready)) return false;
  if (f.priority !== null && it.priority !== f.priority) return false;
  const q = f.query.trim().toLowerCase();
  if (q === '') return true;
  const q2 = q.startsWith('#') ? q.slice(1) : q;
  return it.title.toLowerCase().includes(q) || String(it.id).includes(q2);
}

/** Every card reachable upstream and downstream of `id` (itself excluded). */
export function chain(id: number, l: Links): { upstream: Set<number>; downstream: Set<number> } {
  const walk = (next: Map<number, number[]>): Set<number> => {
    const seen = new Set<number>();
    const stack = [id];
    while (stack.length > 0) {
      const cur = stack.pop() as number;
      for (const n of next.get(cur) ?? []) {
        if (n !== id && !seen.has(n)) {
          seen.add(n);
          stack.push(n);
        }
      }
    }
    return seen;
  };
  return { upstream: walk(l.before), downstream: walk(l.after) };
}

export interface Tally {
  count: number;
  done: number;
  inProgress: number;
  points: number;
  donePoints: number;
}

/** Removed items count as neither done nor to do: they are left out. */
export function tally(items: readonly WorkItem[]): Tally {
  const t: Tally = { count: 0, done: 0, inProgress: 0, points: 0, donePoints: 0 };
  for (const it of items) {
    if (it.state_category === 'removed') continue;
    const pts = it.points ?? 0;
    t.count += 1;
    t.points += pts;
    if (it.state_category === 'completed') {
      t.done += 1;
      t.donePoints += pts;
    } else if (isInProgress(it)) t.inProgress += 1;
  }
  return t;
}

/** Distinct priority values of the cards, ascending (1 is highest in Azure DevOps). */
export function priorities(items: readonly WorkItem[]): number[] {
  return [...new Set(items.map((i) => i.priority).filter((p): p is number => p !== null))].sort((a, b) => a - b);
}

/**
 * In one of the profile's blocked states, or flagged blocked by the profile's blocked flag field.
 * Work items and history items alike, so the burndown's blocked layer counts what Blockers does.
 */
export function isBlocked(it: Pick<WorkItem, 'state' | 'blocked_flag'>, profile: Profile): boolean {
  return profile.blocked_states.includes(it.state) || (it.blocked_flag === true && profile.fields.blocked_flag != null);
}

/** The profile tells blocked items apart: it names blocked states or a blocked flag field. */
export function tellsBlocked(profile: Profile): boolean {
  return profile.blocked_states.length > 0 || profile.fields.blocked_flag != null;
}

/** Of a type the profile marks as an external dependency. */
export function isDependencyItem(it: WorkItem, profile: Profile): boolean {
  return profile.dependency_types.includes(it.item_type);
}

/**
 * The "as of" moment of the date rules, ISO 8601: the fetch time (unix seconds) when known
 * (positive), but never before the newest `changed` date (the server's clock may be ahead of
 * the client's, and a change must not lie in the future); without a fetch time, that newest
 * date; without either, now.
 */
export function asOfDate(items: readonly WorkItem[], fetchedAt: number | null = null, now: Date = new Date()): string {
  let best: number | null = null;
  for (const it of items) {
    const t = it.changed ? Date.parse(it.changed) : NaN;
    if (!Number.isNaN(t) && (best === null || t > best)) best = t;
  }
  const fetched = fetchedAt !== null && Number.isFinite(fetchedAt) && fetchedAt > 0 ? fetchedAt * 1000 : null;
  const known = [fetched, best].filter((t): t is number => t !== null);
  return new Date(known.length > 0 ? Math.max(...known) : now.getTime()).toISOString();
}

/** Whole days from `iso` to `asOf`, or null when `iso` is missing or invalid. */
export function daysSince(iso: string | null, asOf: string): number | null {
  if (!iso) return null;
  const a = Date.parse(iso);
  const b = Date.parse(asOf);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.floor((b - a) / 86_400_000);
}

/** Open item whose target date, a whole local day, is over at `asOf`. */
export function isLate(it: WorkItem, asOf: string): boolean {
  if (!it.target || isDone(it)) return false;
  const end = localDayEnd(it.target);
  const now = Date.parse(asOf);
  return end !== null && !Number.isNaN(now) && end <= now;
}

/** Direct children of each item, by parent id, in the order of `items`. */
export function childrenIndex(items: Iterable<WorkItem>): Map<number, WorkItem[]> {
  const kids = new Map<number, WorkItem[]>();
  for (const it of items) {
    if (it.parent === null) continue;
    const list = kids.get(it.parent);
    if (list) list.push(it);
    else kids.set(it.parent, [it]);
  }
  return kids;
}

/** Every descendant of `id` (children, grandchildren...) from a children index. Tolerant of loops. */
export function descendantsIn(id: number, kids: ReadonlyMap<number, WorkItem[]>): WorkItem[] {
  const out: WorkItem[] = [];
  const seen = new Set<number>([id]);
  const stack = [...(kids.get(id) ?? [])];
  while (stack.length > 0) {
    const it = stack.pop() as WorkItem;
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    out.push(it);
    stack.push(...(kids.get(it.id) ?? []));
  }
  return out;
}

/** Every descendant of `id` (children, grandchildren...), from the parent links. */
export function descendants(id: number, items: readonly WorkItem[]): WorkItem[] {
  return descendantsIn(id, childrenIndex(items));
}
