import type { Profile } from '../api/generated/Profile';
import type { WorkItem } from '../api/generated/WorkItem';
import type { MapModel } from './mapModel';
import { DAY, localDayEnd } from './sprints';

export type ViewMode = 'overview' | 'rollup' | 'roadmap' | 'waves' | 'table' | 'attention' | 'sprint';

export interface ViewGroup {
  id: 'progress' | 'plan' | 'act' | 'items';
  caption: string;
  views: ReadonlyArray<readonly [ViewMode, string]>;
}

// Every ViewMode must appear in exactly one group.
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
      ['waves', 'Waves'],
      ['roadmap', 'Roadmap'],
    ],
  },
  {
    id: 'act',
    caption: 'Act',
    views: [['attention', 'Attention']],
  },
  { id: 'items', caption: 'Items', views: [['table', 'Table']] },
];

export const VIEWS: ReadonlyArray<readonly [ViewMode, string]> = VIEW_GROUPS.flatMap((g) => g.views);

export const DEFAULT_VIEW: ViewMode = 'overview';

export interface OpenedView {
  view: ViewMode;
  filter?: string;
}

// Removed views that users may still have stored in the browser as their last tab.
const MOVED = {
  map: { view: 'roadmap' },
  blockers: { view: 'attention', filter: 'heldUp' },
} satisfies Record<string, OpenedView>;

export type SavedView = ViewMode | keyof typeof MOVED;

// Saving writes every project's state, so translating on read would lose mappings for unopened projects.
export function savedView(value: unknown): SavedView | undefined {
  const moved = (Object.keys(MOVED) as Array<keyof typeof MOVED>).find((v) => v === value);
  return moved ?? VIEWS.find(([v]) => v === value)?.[0];
}

export function openedView(saved: SavedView = DEFAULT_VIEW): OpenedView {
  return Object.hasOwn(MOVED, saved) ? MOVED[saved as keyof typeof MOVED] : { view: saved as ViewMode };
}

export type StatusFilter = 'all' | 'open' | 'done';

export interface Filters {
  query: string;
  status: StatusFilter;
  readyOnly: boolean;
  priority: number | null;
}

export const noFilters: Filters = { query: '', status: 'all', readyOnly: false, priority: null };

export function isDone(it: Pick<WorkItem, 'state_category'>): boolean {
  return it.state_category === 'completed' || it.state_category === 'removed';
}

export function isInProgress(it: Pick<WorkItem, 'state_category'>): boolean {
  return it.state_category === 'in_progress' || it.state_category === 'resolved';
}

// The order of the backlog in Azure DevOps (Stack Rank or Backlog Priority, as the profile says); the server itself
// answers in ID order. Items without a rank come last.
export function byBacklog(a: Pick<WorkItem, 'id' | 'rank'>, b: Pick<WorkItem, 'id' | 'rank'>): number {
  // Infinity - Infinity is NaN, which is falsy: ties fall through to the ID.
  return (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.id - b.id;
}

export interface CardRow {
  item: WorkItem;
  group: WorkItem | null;
  column: number;
}

export function cardRows(model: MapModel): CardRow[] {
  const out: CardRow[] = [];
  for (const g of model.groups) {
    g.cells.forEach((cell, column) => {
      for (const item of cell) out.push({ item, group: g.item, column });
    });
  }
  return out;
}

export interface LinkEnds {
  before: Map<number, number[]>;
  after: Map<number, number[]>;
}

export interface Links extends LinkEnds {
  open: LinkEnds;
}

export function openEdges(model: MapModel): MapModel['edges'] {
  return model.openLinks.map((l) => l.edge);
}

export function links(model: MapModel): Links {
  return { ...linksOf(model.edges), open: linksOf(openEdges(model)) };
}

export function linksOf(edges: ReadonlyArray<readonly [number, number]>): LinkEnds {
  const before = new Map<number, number[]>();
  const after = new Map<number, number[]>();
  const add = (to: Map<number, number[]>, id: number, other: number): void => {
    const ids = to.get(id);
    if (ids) ids.push(other);
    else to.set(id, [other]);
  };
  for (const [p, s] of edges) {
    add(after, p, s);
    add(before, s, p);
  }
  return { before, after };
}

export function isReady(id: number, l: Links): boolean {
  return !l.open.before.has(id);
}

export interface Wait {
  id: number;
  inDone: number | null;
}

// What each card still waits on: the predecessor card, or its open linked items when that card is done (inDone holds its id).
export function waitsOn(model: MapModel): Map<number, Wait[]> {
  const done = new Set(
    cardRows(model)
      .filter((r) => isDone(r.item))
      .map((r) => r.item.id),
  );
  const out = new Map<number, Wait[]>();
  for (const { edge, items } of model.openLinks) {
    const [p, s] = edge;
    const ids = done.has(p) ? [...new Set(items.map(([item]) => item))] : [p];
    out.set(s, [...(out.get(s) ?? []), ...ids.map((id) => ({ id, inDone: done.has(p) ? p : null }))]);
  }
  return out;
}

export function heldText(waits: readonly Wait[]): string | null {
  const held = waits.flatMap((w) => (w.inDone === null ? [] : [`#${w.id}, still open in finished #${w.inDone}`]));
  return held.length > 0 ? held.join('; ') : null;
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

export function chain(id: number, l: LinkEnds): { upstream: Set<number>; downstream: Set<number> } {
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

// Azure DevOps numbers priority with 1 as highest, so sort ascending.
export function priorities(items: readonly WorkItem[]): number[] {
  return [...new Set(items.map((i) => i.priority).filter((p): p is number => p !== null))].sort((a, b) => a - b);
}

export function isBlocked(it: Pick<WorkItem, 'state' | 'blocked_flag'>, profile: Profile): boolean {
  return profile.blocked_states.includes(it.state) || (it.blocked_flag === true && profile.fields.blocked_flag != null);
}

// The one rule for open work held back, shared by the sprint bars and the burndown.
export function isHeldBack(
  it: Pick<WorkItem, 'id' | 'state' | 'blocked_flag'>,
  waiting: ReadonlySet<number>,
  profile: Profile,
): boolean {
  return isBlocked(it, profile) || waiting.has(it.id);
}

export function tellsBlocked(profile: Profile): boolean {
  return profile.blocked_states.length > 0 || profile.fields.blocked_flag != null;
}

export function isDependencyItem(it: WorkItem, profile: Profile): boolean {
  return profile.dependency_types.includes(it.item_type);
}

// Clamp to the newest changed date in case the server clock is ahead of the client clock.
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

export function daysSince(iso: string | null, asOf: string): number | null {
  if (!iso) return null;
  const a = Date.parse(iso);
  const b = Date.parse(asOf);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.floor((b - a) / DAY);
}

export function isLate(it: WorkItem, asOf: string): boolean {
  if (!it.target || isDone(it)) return false;
  const end = localDayEnd(it.target);
  const now = Date.parse(asOf);
  return end !== null && !Number.isNaN(now) && end <= now;
}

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
