import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { chain, daysSince, isBlocked, isDependencyItem, isDone, type Links } from '../../domain/workspace';

export interface BlockedRow {
  item: WorkItem;
  /** Days in the current state, null when no date is known. */
  age: number | null;
  /** Title of the parent, if known. */
  parentTitle: string | null;
  /** Open cards downstream plus open descendants. */
  holdsUp: number;
}

export interface DependencyRow {
  item: WorkItem;
  age: number | null;
  late: boolean;
  parentTitle: string | null;
  /** Titles of the successors (cards only). */
  waiting: WorkItem[];
  /** Open descendants of the parent, the item itself excluded. */
  affects: number;
}

export interface Inputs {
  byId: Map<number, WorkItem>;
  profile: Profile;
  links: Links;
  asOf: string;
  /** Ids of the cards of the map model. */
  cardIds: ReadonlySet<number>;
}

function childrenMap(items: Iterable<WorkItem>): Map<number, WorkItem[]> {
  const kids = new Map<number, WorkItem[]>();
  for (const it of items) if (it.parent !== null) kids.set(it.parent, [...(kids.get(it.parent) ?? []), it]);
  return kids;
}

/** Open descendants of `id`, `id` itself excluded. Cycle safe. */
export function openDescendants(id: number, kids: Map<number, WorkItem[]>): number {
  const seen = new Set<number>([id]);
  const stack = [...(kids.get(id) ?? [])];
  let n = 0;
  while (stack.length > 0) {
    const it = stack.pop() as WorkItem;
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    if (!isDone(it)) n += 1;
    stack.push(...(kids.get(it.id) ?? []));
  }
  return n;
}

export function ageOf(it: WorkItem, asOf: string): number | null {
  return daysSince(it.state_changed, asOf) ?? daysSince(it.changed, asOf);
}

export function isLate(it: WorkItem, asOf: string): boolean {
  if (!it.target || isDone(it)) return false;
  const t = Date.parse(it.target);
  const now = Date.parse(asOf);
  return !Number.isNaN(t) && !Number.isNaN(now) && t < now;
}

const ageKey = (a: number | null): number => a ?? -1;

export function blockedRows(inp: Inputs): BlockedRow[] {
  const kids = childrenMap(inp.byId.values());
  const rows: BlockedRow[] = [];
  for (const item of inp.byId.values()) {
    if (isDone(item) || !isBlocked(item, inp.profile)) continue;
    let holds = openDescendants(item.id, kids);
    if (inp.cardIds.has(item.id)) {
      for (const d of chain(item.id, inp.links).downstream) {
        const o = inp.byId.get(d);
        if (o && !isDone(o)) holds += 1;
      }
    }
    rows.push({
      item,
      age: ageOf(item, inp.asOf),
      parentTitle: item.parent === null ? null : (inp.byId.get(item.parent)?.title ?? null),
      holdsUp: holds,
    });
  }
  return rows.sort((a, b) => ageKey(b.age) - ageKey(a.age) || a.item.id - b.item.id);
}

/** Open ones first (oldest first), then closed ones. */
export function dependencyRows(inp: Inputs): { open: DependencyRow[]; closed: DependencyRow[] } {
  const kids = childrenMap(inp.byId.values());
  const open: DependencyRow[] = [];
  const closed: DependencyRow[] = [];
  for (const item of inp.byId.values()) {
    if (!isDependencyItem(item, inp.profile)) continue;
    const parent = item.parent === null ? undefined : inp.byId.get(item.parent);
    const waiting = (inp.links.after.get(item.id) ?? [])
      .map((i) => inp.byId.get(i))
      .filter((o): o is WorkItem => o !== undefined);
    const row: DependencyRow = {
      item,
      age: ageOf(item, inp.asOf),
      late: isLate(item, inp.asOf),
      parentTitle: parent?.title ?? null,
      waiting,
      affects: parent ? openDescendants(parent.id, kids) - (isDone(item) ? 0 : 1) : 0,
    };
    (isDone(item) ? closed : open).push(row);
  }
  const byAge = (a: DependencyRow, b: DependencyRow): number => ageKey(b.age) - ageKey(a.age) || a.item.id - b.item.id;
  return { open: open.sort(byAge), closed: closed.sort(byAge) };
}

export function summary(blocked: BlockedRow[], openDeps: number): string {
  const parts = [`${blocked.length} blocked`, `${openDeps} open external dependenc${openDeps === 1 ? 'y' : 'ies'}`];
  const oldest = blocked.reduce((m, r) => Math.max(m, r.age ?? -1), -1);
  if (oldest >= 0) parts.push(`oldest ${oldest} day${oldest === 1 ? '' : 's'}`);
  return parts.join(' · ');
}
