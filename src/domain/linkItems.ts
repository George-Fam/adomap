import type { Profile } from '../api/generated/Profile';
import type { WorkItem } from '../api/generated/WorkItem';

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
