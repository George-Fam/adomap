import type { Profile } from '../api/generated/Profile';
import type { Snapshot } from '../api/generated/Snapshot';
import type { WorkItem } from '../api/generated/WorkItem';
import { isDone } from './workspace';

export interface MapOptions {
  groupLevel?: number;
  cardLevel?: number;
}

export interface MapColumn {
  path: string | null;
  name: string;
  start: string | null;
  finish: string | null;
}

export interface MapGroup {
  item: WorkItem | null;
  // Parallel to MapModel.columns: same length and order.
  cells: WorkItem[][];
}

export interface MapModel {
  groupLevel: number;
  cardLevel: number;
  columns: MapColumn[];
  groups: MapGroup[];
  waves: Map<number, number> | null;
  cycles: number[][];
  edges: Edge[];
  openLinks: OpenLink[];
}

type Edge = readonly [predecessor: number, successor: number];

export interface OpenLink {
  // Shares the tuple instance with MapModel.edges so callers can compare by reference.
  edge: Edge;
  items: Edge[];
}

export interface WaveOrder {
  waves: Map<number, number>;
  cycles: number[][];
}

export function columnIndex(columns: readonly MapColumn[]): Map<string, number> {
  const idx = new Map<string, number>();
  columns.forEach((c, i) => {
    if (c.path !== null && !idx.has(c.path)) idx.set(c.path, i);
  });
  return idx;
}

export function visibleLevels(profile: Profile): number[] {
  const hidden = new Set(profile.hidden_types);
  const out: number[] = [];
  profile.levels.forEach((level, i) => {
    if (level.types.some((t) => !hidden.has(t))) out.push(i);
  });
  return out;
}

export function isShownCard(profile: Profile): (it: Pick<WorkItem, 'item_type' | 'state'>) => boolean {
  const hiddenTypes = new Set(profile.hidden_types);
  const hiddenStates = new Set(profile.hidden_states);
  return (it) => !hiddenTypes.has(it.item_type) && !hiddenStates.has(it.state);
}

export function mapColumns(iterations: Snapshot['iterations']): MapColumn[] {
  return [
    ...iterations.map((i) => ({ path: i.path as string | null, name: i.name, start: i.start, finish: i.finish })),
    { path: null, name: 'Unplanned', start: null, finish: null },
  ];
}

// Prefer a level with cards in a sprint so sprint views like Roadmap do not open empty when higher items sit in Unplanned.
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

// Drop empty undated iterations (Azure DevOps Services creates three unused defaults) while keeping Unplanned.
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

export function* ancestors(item: WorkItem, byId: ReadonlyMap<number, WorkItem>): Generator<WorkItem> {
  const seen = new Set<number>([item.id]);
  let cur = item.parent === null ? undefined : byId.get(item.parent);
  while (cur && !seen.has(cur.id)) {
    yield cur;
    seen.add(cur.id);
    cur = cur.parent === null ? undefined : byId.get(cur.parent);
  }
}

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

  const ordered = [...groups.entries()].sort(([a], [b]) => Number(a === null) - Number(b === null));

  let waves: Map<number, number> | null = null;
  let cycles: number[][] = [];
  const edges: Edge[] = [];
  const openLinks: OpenLink[] = [];
  if (snapshot.dependencies.length > 0) {
    const cardIds = new Set(cards.map((c) => c.id));
    const cardOf = (id: number): number | null => {
      const it = byId.get(id);
      if (!it) return null;
      if (cardIds.has(it.id)) return it.id;
      const anc = ancestorIn(it, cardTypes);
      return anc && cardIds.has(anc.id) ? anc.id : null;
    };
    const isOpen = (id: number): boolean => {
      const it = byId.get(id);
      return it !== undefined && !isDone(it);
    };
    const pairs = new Map<string, OpenLink>();
    for (const d of snapshot.dependencies) {
      const [a, b] = [cardOf(d.predecessor), cardOf(d.successor)];
      if (a === null || b === null || a === b) continue;
      let pair = pairs.get(`${a}>${b}`);
      if (!pair) {
        pair = { edge: [a, b], items: [] };
        pairs.set(`${a}>${b}`, pair);
        edges.push(pair.edge);
      }
      // A link blocks only while both linked items are open; the state of their cards does not matter.
      if (isOpen(d.predecessor) && isOpen(d.successor)) pair.items.push([d.predecessor, d.successor]);
    }
    openLinks.push(...[...pairs.values()].filter((p) => p.items.length > 0));
    ({ waves, cycles } = layer(
      cards.map((c) => c.id),
      openLinks.map((l) => l.edge),
    ));
  }

  return { groupLevel, cardLevel, columns, groups: ordered.map(([, g]) => g), waves, cycles, edges, openLinks };
}

// Whole chain including finished work. Computed only when done cards are shown so buildMap does not lay out twice.
export function historicalOrder(model: MapModel): WaveOrder {
  return layer(
    model.groups.flatMap((g) => g.cells.flat().map((c) => c.id)),
    model.edges,
  );
}

function layer(ids: readonly number[], edges: MapModel['edges']): WaveOrder {
  const succ = new Map<number, Set<number>>(ids.map((id) => [id, new Set()]));
  const indeg = new Map<number, number>(ids.map((id) => [id, 0]));
  for (const [p, s] of edges) {
    succ.get(p)?.add(s);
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

  const rest = ids.filter((id) => !waves.has(id));
  return { waves, cycles: rest.length > 0 ? sccs(rest, succ) : [] };
}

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
