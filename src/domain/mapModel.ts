import type { Dependency } from '../api/generated/Dependency';
import type { Profile } from '../api/generated/Profile';
import type { Snapshot } from '../api/generated/Snapshot';
import type { WorkItem } from '../api/generated/WorkItem';

export interface MapOptions {
  /** Index into `profile.levels`. */
  groupLevel?: number;
  /** Index into `profile.levels`. */
  cardLevel?: number;
}

export interface MapColumn {
  /** Iteration path, or null for the trailing "unplanned" column. */
  path: string | null;
  name: string;
  /** ISO 8601 dates from the iteration; null when unknown and for "unplanned". */
  start: string | null;
  finish: string | null;
}

export interface MapGroup {
  /** The group item, or null for the "ungrouped" group. */
  item: WorkItem | null;
  /** Cards per column, same length and order as `MapModel.columns`. */
  cells: WorkItem[][];
}

export interface MapModel {
  groupLevel: number;
  cardLevel: number;
  columns: MapColumn[];
  groups: MapGroup[];
  /** Card id -> wave (0-based). Null when there are no dependencies. Cards on or behind a cycle have none. */
  waves: Map<number, number> | null;
  /** Sets of card ids that depend on each other in a cycle. */
  cycles: number[][];
  /** Dependencies rolled up to cards, as [predecessor, successor] card ids. Deduplicated, no self-links. */
  edges: Array<readonly [number, number]>;
}

/** Iteration path -> index of its first column. Columns without a path (Unplanned) are left out. */
export function columnIndex(columns: readonly MapColumn[]): Map<string, number> {
  const idx = new Map<string, number>();
  columns.forEach((c, i) => {
    if (c.path !== null && !idx.has(c.path)) idx.set(c.path, i);
  });
  return idx;
}

/** Indices of levels that still have at least one non-hidden type. */
export function visibleLevels(profile: Profile): number[] {
  const hidden = new Set(profile.hidden_types);
  const out: number[] = [];
  profile.levels.forEach((level, i) => {
    if (level.types.some((t) => !hidden.has(t))) out.push(i);
  });
  return out;
}

/** Whether Map shows `it` as a card at a level of its type: neither its type nor its state is hidden. */
function isShownCard(profile: Profile): (it: Pick<WorkItem, 'item_type' | 'state'>) => boolean {
  const hiddenTypes = new Set(profile.hidden_types);
  const hiddenStates = new Set(profile.hidden_states);
  return (it) => !hiddenTypes.has(it.item_type) && !hiddenStates.has(it.state);
}

/** Map's columns: one per iteration, in order, then the trailing "unplanned" one. */
export function mapColumns(iterations: Snapshot['iterations']): MapColumn[] {
  return [
    ...iterations.map((i) => ({ path: i.path as string | null, name: i.name, start: i.start, finish: i.finish })),
    { path: null, name: 'Unplanned', start: null, finish: null },
  ];
}

/**
 * The card level Map opens at when none was chosen (#140): the highest visible level below
 * `groupLevel` that has a shown card in an iteration column, else `groupLevel` itself when it has
 * one. A level whose cards all fall in Unplanned (portfolio items in the root iteration, say) would
 * open on an empty grid, so it counts only when no level has a planned card. Null when no such
 * level has a card at all.
 */
export function highestLevelWithCards(
  snapshot: {
    items: ReadonlyArray<Pick<WorkItem, 'item_type' | 'state' | 'iteration'>>;
    iterations: Snapshot['iterations'];
  },
  profile: Profile,
  groupLevel: number,
): number | null {
  const shown = snapshot.items.filter(isShownCard(profile));
  const columnOf = columnIndex(mapColumns(snapshot.iterations));
  const typesIn = (list: typeof shown): Set<string> => new Set(list.map((it) => it.item_type));
  const planned = typesIn(shown.filter((it) => columnOf.has(it.iteration)));
  const any = typesIn(shown);
  const vis = visibleLevels(profile);
  const below = vis.filter((i) => i > groupLevel);
  const candidates = vis.includes(groupLevel) ? [...below, groupLevel] : below;
  const has =
    (present: Set<string>) =>
    (i: number): boolean =>
      (profile.levels[i]?.types ?? []).some((t) => present.has(t));
  return candidates.find(has(planned)) ?? candidates.find(has(any)) ?? null;
}

/**
 * `model` without the iteration columns that have neither dates nor cards (#159): a server's default
 * iterations nobody uses (Azure DevOps Services creates three) would show as empty columns in the
 * Roadmap and Map. Unplanned stays. `model` itself when nothing is left out.
 */
export function withoutIdleColumns(model: MapModel): MapModel {
  const keep = model.columns.map(
    (c, i) =>
      c.path === null ||
      c.start !== null ||
      c.finish !== null ||
      model.groups.some((g) => (g.cells[i]?.length ?? 0) > 0),
  );
  if (keep.every(Boolean)) return model;
  return {
    ...model,
    columns: model.columns.filter((_, i) => keep[i]),
    groups: model.groups.map((g) => ({ ...g, cells: g.cells.filter((_, i) => keep[i]) })),
  };
}

/** Walk a work item's ancestors (parent, grandparent, ...) while guarding against cycles. */
export function* ancestors(item: WorkItem, byId: ReadonlyMap<number, WorkItem>): Generator<WorkItem> {
  const seen = new Set<number>([item.id]);
  let cur = item.parent === null ? undefined : byId.get(item.parent);
  while (cur && !seen.has(cur.id)) {
    yield cur;
    seen.add(cur.id);
    cur = cur.parent === null ? undefined : byId.get(cur.parent);
  }
}

/** Nearest ancestor of `item` (not the item itself) whose type is in `types`. Tolerates skipped levels and loops. */
export function ancestorOfType(
  item: WorkItem,
  byId: ReadonlyMap<number, WorkItem>,
  types: ReadonlySet<string>,
): WorkItem | null {
  for (const a of ancestors(item, byId)) {
    if (types.has(a.item_type)) return a;
  }
  return null;
}

export function buildMap(snapshot: Snapshot, profile: Profile, options: MapOptions = {}): MapModel {
  const [d0, d1] = visibleLevels(profile);
  const groupLevel = options.groupLevel ?? d0 ?? 0;
  const cardLevel = options.cardLevel ?? d1 ?? groupLevel;

  const typesOf = (idx: number): Set<string> => new Set(profile.levels[idx]?.types ?? []);
  const groupTypes = typesOf(groupLevel);
  const cardTypes = typesOf(cardLevel);
  const isVisible = isShownCard(profile);

  const byId = new Map<number, WorkItem>(snapshot.items.map((it) => [it.id, it]));
  const ancestorIn = (it: WorkItem, types: Set<string>): WorkItem | null => ancestorOfType(it, byId, types);

  const columns = mapColumns(snapshot.iterations);
  const columnOf = columnIndex(columns);
  const unplanned = columns.length - 1;

  const groups = new Map<number | null, MapGroup>();
  const newGroup = (item: WorkItem | null): MapGroup => ({
    item,
    cells: columns.map(() => []),
  });
  for (const it of snapshot.items) {
    if (groupLevel !== cardLevel && groupTypes.has(it.item_type) && isVisible(it)) {
      groups.set(it.id, newGroup(it));
    }
  }

  const cards: WorkItem[] = [];
  for (const it of snapshot.items) {
    if (!cardTypes.has(it.item_type) || !isVisible(it)) continue;
    cards.push(it);
    const anc = groupLevel === cardLevel ? null : ancestorIn(it, groupTypes);
    const key = anc && groups.has(anc.id) ? anc.id : null;
    let group = groups.get(key);
    if (!group) {
      group = newGroup(null);
      groups.set(null, group);
    }
    group.cells[columnOf.get(it.iteration) ?? unplanned]?.push(it);
  }

  // Ungrouped goes last.
  const ordered = [...groups.entries()].sort(([a], [b]) => Number(a === null) - Number(b === null));

  let waves: Map<number, number> | null = null;
  let cycles: number[][] = [];
  const edges: Array<readonly [number, number]> = [];
  if (snapshot.dependencies.length > 0) {
    const cardIds = new Set(cards.map((c) => c.id));
    const cardOf = (id: number): number | null => {
      const it = byId.get(id);
      if (!it) return null;
      if (cardIds.has(it.id)) return it.id;
      const anc = ancestorIn(it, cardTypes);
      return anc && cardIds.has(anc.id) ? anc.id : null;
    };
    const seen = new Set<string>();
    for (const d of snapshot.dependencies) {
      const [a, b] = [cardOf(d.predecessor), cardOf(d.successor)];
      if (a === null || b === null || a === b || seen.has(`${a}>${b}`)) continue;
      seen.add(`${a}>${b}`);
      edges.push([a, b] as const);
    }
    ({ waves, cycles } = layer(
      cards.map((c) => c.id),
      snapshot.dependencies,
      cardOf,
    ));
  }

  return { groupLevel, cardLevel, columns, groups: ordered.map(([, g]) => g), waves, cycles, edges };
}

function layer(
  ids: number[],
  deps: readonly Dependency[],
  cardOf: (id: number) => number | null,
): { waves: Map<number, number>; cycles: number[][] } {
  const succ = new Map<number, Set<number>>(ids.map((id) => [id, new Set()]));
  const indeg = new Map<number, number>(ids.map((id) => [id, 0]));
  for (const d of deps) {
    const p = cardOf(d.predecessor);
    const s = cardOf(d.successor);
    if (p === null || s === null || p === s) continue;
    const set = succ.get(p);
    if (!set || set.has(s)) continue;
    set.add(s);
    indeg.set(s, (indeg.get(s) ?? 0) + 1);
  }

  const waves = new Map<number, number>();
  let current = ids.filter((id) => indeg.get(id) === 0);
  let n = 0;
  while (current.length > 0) {
    const next: number[] = [];
    for (const id of current) {
      waves.set(id, n);
      for (const s of succ.get(id) ?? []) {
        const left = (indeg.get(s) ?? 0) - 1;
        indeg.set(s, left);
        if (left === 0) next.push(s);
      }
    }
    current = next;
    n += 1;
  }

  // Cards left over are on a cycle or behind one. Report the cycles (components of size > 1).
  const rest = ids.filter((id) => !waves.has(id));
  return { waves, cycles: rest.length > 0 ? sccs(rest, succ) : [] };
}

/** Tarjan: strongly connected components with more than one node. */
function sccs(nodes: number[], succ: Map<number, Set<number>>): number[][] {
  const inRest = new Set(nodes);
  const index = new Map<number, number>();
  const low = new Map<number, number>();
  const onStack = new Set<number>();
  const stack: number[] = [];
  const out: number[][] = [];
  let counter = 0;
  const visit = (v: number): void => {
    index.set(v, counter);
    low.set(v, counter);
    counter += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of succ.get(v) ?? []) {
      if (!inRest.has(w)) continue;
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v) ?? 0, low.get(w) ?? 0));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v) ?? 0, index.get(w) ?? 0));
      }
    }
    if (low.get(v) === index.get(v)) {
      const comp: number[] = [];
      let w: number | undefined;
      do {
        w = stack.pop();
        if (w === undefined) break;
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length > 1) out.push(comp.sort((a, b) => a - b));
    }
  };
  for (const v of nodes) if (!index.has(v)) visit(v);
  return out;
}
