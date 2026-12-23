import type { WorkItem } from '../../api/generated/WorkItem';
import { chain, isDone, linksOf } from '../../domain/workspace';
import type { Edge } from './layout';
import { longestFirst, startFinder, type Reach } from './starts';

export const FOCUS_ABOVE = 40;

export interface FocusState {
  // Null until somebody chooses: then the number of cards decides.
  on: boolean | null;
  start: number | null;
  // One look at one chain from the side panel. It lies over the choice and never changes it.
  look: Look | null;
}

export interface Look {
  start: number;
  // What leaving has to put back: done cards that were hidden, another chain in focus, the zoom.
  doneShown: boolean;
  overChain: boolean;
  scale: number;
}

export const focusWanted = (f: FocusState, cards: number): boolean => f.look !== null || (f.on ?? cards > FOCUS_ABOVE);

export function startAt(f: FocusState, start: number | null): FocusState {
  return f.look && start !== null ? { ...f, look: { ...f.look, start } } : { on: true, start, look: null };
}

// A look from within a look still goes back to what was there before the first one.
export function lookAt(f: FocusState, look: Look): FocusState {
  const { look: first } = f;
  return { ...f, look: { ...look, ...first, start: look.start, doneShown: look.doneShown || !!first?.doneShown } };
}

export function leave(f: FocusState): FocusState {
  return f.look ? { ...f, look: null } : { ...f, on: false };
}

export interface FocusInput {
  cards: readonly WorkItem[];
  edges: readonly Edge[];
  ordering: readonly Edge[];
  waves: ReadonlyMap<number, number>;
  planned: ReadonlyMap<number, number>;
  loaded: (id: number) => boolean;
  visible: (id: number) => boolean;
  start: number | null;
}

export interface ChainFacts {
  start: WorkItem;
  cards: number;
  points: number;
  waves: number;
}

export interface Fold extends ChainFacts {
  links: number;
  toChain: number;
}

export interface HiddenLinks {
  done: number;
  filtered: number;
  folded: number;
}

export interface ChainFocus extends ChainFacts {
  shown: ReadonlySet<number>;
  away: { filtered: number; done: number; links: number };
  rank: number;
  folds: Fold[];
  loose: { cards: number; toChain: number };
  filtered: { cards: number; links: number };
  total: number;
  hidden: ReadonlyMap<number, HiddenLinks>;
}

interface Group extends ChainFacts {
  reach: Reach;
}

// Keep hidden cards in the chain; fold the connected parts left after removing it so no ordering link crosses folds.
// This keeps every hidden card and link accounted for.
export function focusChain(input: FocusInput): ChainFocus | null {
  const { cards, edges, ordering, waves, planned, loaded, visible } = input;
  if (!cards.some((c) => visible(c.id))) return null;
  const items = new Map(cards.map((c) => [c.id, c]));
  const links = linksOf(ordering);
  const near = (id: number): number[] => [...(links.before.get(id) ?? []), ...(links.after.get(id) ?? [])];

  const seenOf = (ids: readonly number[]): WorkItem[] => ids.filter(visible).flatMap((id) => items.get(id) ?? []);
  const pointsOf = (seen: readonly WorkItem[]): number => seen.reduce((n, c) => n + (c.points ?? 0), 0);
  const wavesOf = (seen: readonly WorkItem[], of: ReadonlyMap<number, number>): number =>
    new Set(seen.flatMap((c) => of.get(c.id) ?? [])).size;
  const reachOf = (seen: readonly WorkItem[]): Reach => ({
    waves: wavesOf(seen, waves),
    points: pointsOf(seen),
  });
  const factsOf = (start: WorkItem, seen: readonly WorkItem[], reach: Reach): Group => ({
    start,
    cards: seen.length,
    points: pointsOf(seen),
    waves: wavesOf(seen, planned),
    reach,
  });
  const findStart = startFinder({ cards, after: links.after, waves, visible });
  const groupFacts = (ids: readonly number[]): Group | null => {
    const found = findStart(ids);
    return found && factsOf(found.start, seenOf(ids), found.reach);
  };

  const linkedGroups = (without: ReadonlySet<number>): number[][] => {
    const seen = new Set(without);
    const out: number[][] = [];
    for (const { id } of cards) {
      if (seen.has(id) || near(id).length === 0) continue;
      seen.add(id);
      const group = [id];
      for (const cur of group)
        for (const n of near(cur)) {
          if (seen.has(n)) continue;
          seen.add(n);
          group.push(n);
        }
      out.push(group);
    }
    return out;
  };

  const start =
    (input.start === null ? undefined : items.get(input.start)) ??
    linkedGroups(new Set())
      .flatMap((g) => groupFacts(g) ?? [])
      .sort(longestFirst)[0]?.start;
  if (!start) return null;

  const { upstream, downstream } = chain(start.id, links);
  const members = new Set([start.id, ...upstream, ...downstream]);
  const seen = seenOf([...members]);
  const own = factsOf(start, seen, reachOf(seen));
  const shown = new Set(seen.map((c) => c.id));

  const groupOf = new Map<number, Group & Fold>();
  const groups: Array<Group & Fold> = [];
  for (const ids of linkedGroups(members)) {
    const f = groupFacts(ids);
    if (!f) continue;
    const fold = { ...f, links: 0, toChain: 0 };
    groups.push(fold);
    for (const id of ids) groupOf.set(id, fold);
  }
  const outside = cards.filter((it) => !members.has(it.id));
  const loose = { cards: outside.filter((it) => visible(it.id) && !groupOf.has(it.id)).length, toChain: 0 };
  const filtered = { cards: outside.filter((it) => loaded(it.id) && !visible(it.id)).length, links: 0 };
  const unseen = [...members].filter((id) => loaded(id) && !visible(id)).length;
  const away = { filtered: unseen, done: members.size - shown.size - unseen, links: 0 };

  const hidden = new Map<number, HiddenLinks>();
  const hide = (id: number, other: number): void => {
    const it = items.get(other);
    if (!shown.has(id) || shown.has(other) || !it) return;
    const h = hidden.get(id) ?? { done: 0, filtered: 0, folded: 0 };
    if (isDone(it)) h.done += 1;
    else if (!visible(other)) h.filtered += 1;
    else h.folded += 1;
    hidden.set(id, h);
  };
  const orders = new Set(ordering);
  for (const edge of edges) {
    const [a, b] = edge;
    hide(a, b);
    hide(b, a);
    const orderly = orders.has(edge);
    if (members.has(a) && members.has(b)) {
      if (orderly && !(shown.has(a) && shown.has(b))) away.links += 1;
      continue;
    }
    if (!members.has(a) && !members.has(b)) {
      if (orderly) (groupOf.get(a) ?? filtered).links += 1;
      continue;
    }
    const [inside, out] = members.has(a) ? [a, b] : [b, a];
    if (!orderly && !(shown.has(inside) && visible(out))) continue;
    const part = groupOf.get(out) ?? (visible(out) ? loose : null);
    if (part) part.toChain += 1;
    else filtered.links += 1;
  }

  return {
    start,
    cards: own.cards,
    points: own.points,
    waves: own.waves,
    shown,
    away,
    rank: 1 + groups.filter((g) => longestFirst(g, own) < 0).length,
    folds: groups.sort(longestFirst),
    loose,
    filtered,
    total: cards.filter((it) => loaded(it.id)).length,
    hidden,
  };
}
