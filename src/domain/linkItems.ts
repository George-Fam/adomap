import type { Dependency } from '../api/generated/Dependency';
import type { Profile } from '../api/generated/Profile';
import type { WorkItem } from '../api/generated/WorkItem';
import { chain, isDone, linksOf, type LinkEnds } from './workspace';

// Link-only items live in `snapshot.items` solely to judge dependency links and are
// recognised only by type from the profile. They must never be drawn or counted (no card,
// row, count, point, date or rule). Keep this rule aligned with `link_only_types` in
// `crates/adomap-core/src/azure_devops/linked.rs`.
export function isLinkOnly(profile: Profile): (it: Pick<WorkItem, 'item_type'>) => boolean {
  const hidden = new Set(profile.hidden_types);
  const listed = new Set([...profile.levels.flatMap((l) => l.types), ...(profile.dependency_types ?? [])]);
  return (it) => hidden.has(it.item_type) || !listed.has(it.item_type);
}

export interface SplitItems {
  counted: WorkItem[];
  linkItems: Map<number, WorkItem>;
}

// Split at the boundary where a view context is built so every view and MCP tool reads only
// counted items from `byId`.
export function splitItems(items: readonly WorkItem[], profile: Profile): SplitItems {
  const linkOnly = isLinkOnly(profile);
  const counted: WorkItem[] = [];
  const linkItems = new Map<number, WorkItem>();
  for (const it of items) {
    if (linkOnly(it)) linkItems.set(it.id, it);
    else counted.push(it);
  }
  return { counted, linkItems };
}

export interface ItemMaps {
  byId: ReadonlyMap<number, WorkItem>;
  linkItems: ReadonlyMap<number, WorkItem>;
}

// For naming or opening an item a link points to, since its target may be link-only.
export function anyItem(ctx: ItemMaps, id: number): WorkItem | undefined {
  return ctx.byId.get(id) ?? ctx.linkItems.get(id);
}

export interface ItemLinks extends LinkEnds {
  // Open link-only items under a finished item: the chain passes through them, but they are not counted.
  through: ReadonlySet<number>;
  // The same links with the exact items they point to, for rules that compare those items' own dates.
  exact: readonly ExactLink[];
}

export interface ExactLink {
  pred: number;
  succ: number;
  // Listed item to report the predecessor on: itself, or the nearest one above a link-only item, done or not.
  row: number;
}

// A link counts by its endpoints only while both are open. A link-only item stands under its nearest listed ancestor,
// or for itself when that ancestor is finished (the chain passes through it without counting it). If no listed ancestor
// is loaded, it holds nothing back.
export function openItemLinks(dependencies: readonly Dependency[], maps: ItemMaps): ItemLinks {
  const through = new Set<number>();
  const standIn = (id: number): { id: number; row: number } | null => {
    const it = anyItem(maps, id);
    if (!it || isDone(it)) return null;
    const seen = new Set<number>();
    let cur: WorkItem | undefined = it;
    while (cur && maps.linkItems.has(cur.id) && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = cur.parent === null ? undefined : anyItem(maps, cur.parent);
    }
    if (!cur || !maps.byId.has(cur.id)) return null;
    if (!isDone(cur)) return { id: cur.id, row: cur.id };
    through.add(id);
    return { id, row: cur.id };
  };
  const pairs = new Map<string, readonly [number, number]>();
  const exact = new Map<string, ExactLink>();
  for (const { predecessor, successor } of dependencies) {
    const [from, to] = [standIn(predecessor), standIn(successor)];
    if (from === null || to === null || from.id === to.id) continue;
    pairs.set(`${from.id}>${to.id}`, [from.id, to.id]);
    exact.set(`${predecessor}>${successor}`, { pred: predecessor, succ: successor, row: from.row });
  }
  return { ...linksOf([...pairs.values()]), through, exact: [...exact.values()] };
}

export function waitingOnIt(id: number, open: ItemLinks): number[] {
  return [...chain(id, open).downstream].filter((w) => !open.through.has(w));
}
