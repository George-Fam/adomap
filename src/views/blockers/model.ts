import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { dueCheck, type Late } from '../../domain/due';
import type { MapColumn } from '../../domain/mapModel';
import type { ViewContext } from '../contract';
import { plural } from '../shared/format';
import { waitingOnIt, type ItemLinks } from '../../domain/linkItems';
import {
  cardRows,
  chain,
  childrenIndex,
  daysSince,
  descendantsIn,
  isBlocked,
  isDependencyItem,
  isDone,
  tellsBlocked,
  type Links,
} from '../../domain/workspace';

export interface BlockedRow {
  item: WorkItem;
  age: number | null;
  parentTitle: string | null;
  holdsUp: number;
  openBelow: number;
  waiting: number[];
}

export interface DependencyRow {
  item: WorkItem;
  age: number | null;
  late: Late | null;
  parentTitle: string | null;
  waiting: number[];
  waitingCards: WorkItem[];
  affects: number;
}

export interface Inputs {
  byId: Map<number, WorkItem>;
  profile: Profile;
  links: Links;
  sprints: ReadonlyMap<string, MapColumn>;
  openItemLinks: ItemLinks;
  asOf: string;
  cardIds: ReadonlySet<number>;
  isOwn: (item: WorkItem) => boolean;
}

export function openDescendants(id: number, kids: ReadonlyMap<number, WorkItem[]>): number {
  return descendantsIn(id, kids).filter((it) => !isDone(it)).length;
}

// Days since the last state change, falling back to last changed when state_changed is absent.
export function ageOf(it: WorkItem, asOf: string): number | null {
  return daysSince(it.state_changed, asOf) ?? daysSince(it.changed, asOf);
}

const ageKey = (a: number | null): number => a ?? -1;

export function blockedRows(inp: Inputs): BlockedRow[] {
  const kids = childrenIndex(inp.byId.values());
  const rows: BlockedRow[] = [];
  for (const item of inp.byId.values()) {
    if (!inp.isOwn(item) || isDone(item) || !isBlocked(item, inp.profile)) continue;
    const openBelow = openDescendants(item.id, kids);
    let holds = openBelow;
    if (inp.cardIds.has(item.id)) {
      for (const d of chain(item.id, inp.links.open).downstream) {
        const o = inp.byId.get(d);
        if (o && !isDone(o)) holds += 1;
      }
    }
    rows.push({
      item,
      age: ageOf(item, inp.asOf),
      parentTitle: item.parent === null ? null : (inp.byId.get(item.parent)?.title ?? null),
      holdsUp: holds,
      openBelow,
      waiting: waitingOnIt(item.id, inp.openItemLinks),
    });
  }
  return rows.sort((a, b) => ageKey(b.age) - ageKey(a.age) || a.item.id - b.item.id);
}

export function dependencyRows(inp: Inputs): { open: DependencyRow[]; closed: DependencyRow[] } {
  const kids = childrenIndex(inp.byId.values());
  const open: DependencyRow[] = [];
  const closed: DependencyRow[] = [];
  for (const item of inp.byId.values()) {
    if (!inp.isOwn(item) || !isDependencyItem(item, inp.profile)) continue;
    const parent = item.parent === null ? undefined : inp.byId.get(item.parent);
    const waitingCards = (inp.links.open.after.get(item.id) ?? [])
      .map((i) => inp.byId.get(i))
      .filter((o): o is WorkItem => o !== undefined);
    const row: DependencyRow = {
      item,
      age: ageOf(item, inp.asOf),
      late: dueCheck(item, inp.sprints, inp.asOf).late,
      parentTitle: parent?.title ?? null,
      waiting: waitingOnIt(item.id, inp.openItemLinks),
      waitingCards,
      // Open items under the same parent besides this dependency (which is included when open).
      affects: parent ? openDescendants(parent.id, kids) - (isDone(item) ? 0 : 1) : 0,
    };
    (isDone(item) ? closed : open).push(row);
  }
  const byAge = (a: DependencyRow, b: DependencyRow): number => ageKey(b.age) - ageKey(a.age) || a.item.id - b.item.id;
  return { open: open.sort(byAge), closed: closed.sort(byAge) };
}

export interface HeldUp {
  hasBlocked: boolean;
  hasDeps: boolean;
  blocked: BlockedRow[];
  open: DependencyRow[];
  closed: DependencyRow[];
  cardIds: ReadonlySet<number>;
}

export type HeldUpContext = Pick<
  ViewContext,
  'model' | 'profile' | 'byId' | 'links' | 'openItemLinks' | 'isOwn' | 'sprints' | 'asOf'
>;

export function heldUp(ctx: HeldUpContext): HeldUp {
  const cardIds = new Set(cardRows(ctx.model).map((r) => r.item.id));
  const inp = { ...ctx, cardIds };
  const hasBlocked = tellsBlocked(ctx.profile);
  const hasDeps = ctx.profile.dependency_types.length > 0;
  return {
    hasBlocked,
    hasDeps,
    blocked: hasBlocked ? blockedRows(inp) : [],
    ...(hasDeps ? dependencyRows(inp) : { open: [], closed: [] }),
    cardIds,
  };
}

type HeldLists = Pick<HeldUp, 'blocked' | 'open'>;

// An external dependency can itself be blocked: it is in both lists and counts once.
export function heldCount({ blocked, open }: HeldLists): { count: number; both: number } {
  const count = new Set([...blocked, ...open].map((r) => r.item.id)).size;
  return { count, both: blocked.length + open.length - count };
}

export const bothText = (both: number): string => (both === 1 ? '1 is both' : `${both} are both`);

export interface WorstHeld {
  item: WorkItem;
  kind: 'blocked' | 'dependency';
  age: number | null;
  waiting: number;
}

// The first one by the order Attention ranks by: most open items waiting on it, then held the longest.
export function worstHeld({ blocked, open }: HeldLists): WorstHeld | null {
  const row = (kind: WorstHeld['kind']) => (r: BlockedRow | DependencyRow) => ({
    item: r.item,
    kind,
    age: r.age,
    waiting: r.waiting.length,
  });
  const all: WorstHeld[] = [...blocked.map(row('blocked')), ...open.map(row('dependency'))];
  all.sort((a, b) => b.waiting - a.waiting || ageKey(b.age) - ageKey(a.age) || a.item.id - b.item.id);
  return all[0] ?? null;
}

export function summary(blocked: BlockedRow[], open: DependencyRow[]): string {
  const { both } = heldCount({ blocked, open });
  const parts = [
    `${blocked.length} blocked`,
    plural(open.length, 'open external dependency', 'open external dependencies'),
    ...(both > 0 ? [bothText(both)] : []),
  ];
  const oldest = blocked.reduce((m, r) => Math.max(m, r.age ?? -1), -1);
  if (oldest >= 0) parts.push(`oldest ${plural(oldest, 'day')}`);
  return parts.join(' · ');
}
