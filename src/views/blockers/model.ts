import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { lateCheck } from '../../domain/due';
import type { MapColumn } from '../../domain/mapModel';
import { plural } from '../shared/format';
import {
  chain,
  childrenIndex,
  daysSince,
  descendantsIn,
  isBlocked,
  isDependencyItem,
  isDone,
  type Links,
} from '../../domain/workspace';

export interface BlockedRow {
  item: WorkItem;
  age: number | null;
  parentTitle: string | null;
  holdsUp: number;
}

export interface DependencyRow {
  item: WorkItem;
  age: number | null;
  late: boolean;
  parentTitle: string | null;
  waiting: WorkItem[];
  affects: number;
}

export interface Inputs {
  byId: Map<number, WorkItem>;
  profile: Profile;
  links: Links;
  sprints: ReadonlyMap<string, MapColumn>;
  asOf: string;
  cardIds: ReadonlySet<number>;
}

export function openDescendants(id: number, kids: ReadonlyMap<number, WorkItem[]>): number {
  return descendantsIn(id, kids).filter((it) => !isDone(it)).length;
}

export function ageOf(it: WorkItem, asOf: string): number | null {
  return daysSince(it.state_changed, asOf) ?? daysSince(it.changed, asOf);
}

const ageKey = (a: number | null): number => a ?? -1;

export function blockedRows(inp: Inputs): BlockedRow[] {
  const kids = childrenIndex(inp.byId.values());
  const rows: BlockedRow[] = [];
  for (const item of inp.byId.values()) {
    if (isDone(item) || !isBlocked(item, inp.profile)) continue;
    let holds = openDescendants(item.id, kids);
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
    });
  }
  return rows.sort((a, b) => ageKey(b.age) - ageKey(a.age) || a.item.id - b.item.id);
}

export function dependencyRows(inp: Inputs): { open: DependencyRow[]; closed: DependencyRow[] } {
  const kids = childrenIndex(inp.byId.values());
  const open: DependencyRow[] = [];
  const closed: DependencyRow[] = [];
  const isLate = lateCheck(inp.sprints, inp.asOf);
  for (const item of inp.byId.values()) {
    if (!isDependencyItem(item, inp.profile)) continue;
    const parent = item.parent === null ? undefined : inp.byId.get(item.parent);
    const waiting = (inp.links.open.after.get(item.id) ?? [])
      .map((i) => inp.byId.get(i))
      .filter((o): o is WorkItem => o !== undefined);
    const row: DependencyRow = {
      item,
      age: ageOf(item, inp.asOf),
      late: isLate(item),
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
  const parts = [
    `${blocked.length} blocked`,
    plural(openDeps, 'open external dependency', 'open external dependencies'),
  ];
  const oldest = blocked.reduce((m, r) => Math.max(m, r.age ?? -1), -1);
  if (oldest >= 0) parts.push(`oldest ${plural(oldest, 'day')}`);
  return parts.join(' · ');
}
