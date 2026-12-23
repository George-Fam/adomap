import { describe, expect, it } from 'vitest';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { buildMap, historicalOrder } from '../../domain/mapModel';
import { isDone, openEdges } from '../../domain/workspace';
import { profile } from '../../ext/testing';
import { workItem } from '../../testing/workItem';
import {
  focusChain,
  type ChainFocus,
  type FocusInput,
  focusWanted,
  leave,
  lookAt,
  startAt,
  type FocusState,
} from './focus';

const PROFILE = {
  ...profile(),
  levels: [
    { name: 'Features', types: ['Feature'] },
    { name: 'Stories', types: ['Story'] },
  ],
};
const done = { state: 'Closed', state_category: 'completed' } as const;

type Options = { start?: number; showDone?: boolean; filteredOut?: number[] };

function inputOf(items: WorkItem[], links: Array<[number, number]>, o: Options = {}): FocusInput {
  const dependencies = links.map(([predecessor, successor]) => ({ predecessor, successor }));
  const model = buildMap({ items, iterations: [], dependencies } as unknown as Snapshot, PROFILE);
  const waves = (o.showDone ? historicalOrder(model).waves : model.waves) ?? new Map<number, number>();
  const cards = model.groups.flatMap((g) => g.cells.flat());
  const byId = new Map(cards.map((c) => [c.id, c]));
  const loaded = (id: number): boolean => {
    const it = byId.get(id);
    return it !== undefined && (o.showDone === true || !isDone(it));
  };
  return {
    cards,
    edges: model.edges,
    ordering: o.showDone ? model.edges : openEdges(model),
    waves,
    planned: waves,
    loaded,
    visible: (id) => loaded(id) && !o.filteredOut?.includes(id),
    start: o.start ?? null,
  };
}
const focusOf = (...args: Parameters<typeof inputOf>): ChainFocus | null => focusChain(inputOf(...args));
const ids = (f: ChainFocus | null): number[] => [...(f?.shown ?? [])].sort((a, b) => a - b);
const items = (...list: number[]): WorkItem[] => list.map((id) => workItem(id));

describe('what Focus goes back to', () => {
  const undecided: FocusState = { on: null, start: null, look: null };

  it('opens by itself above 40 cards until somebody chooses', () => {
    expect([focusWanted(undecided, 40), focusWanted(undecided, 41)]).toEqual([false, true]);
    expect(focusWanted(leave(undecided), 41)).toBe(false);
    expect(focusWanted(startAt(undecided, 7), 3)).toBe(true);
  });

  it('leaves the choice and the chain before as they were after a look from the side panel', () => {
    for (const before of [undecided, { ...undecided, on: false }, { on: true, start: 7, look: null }]) {
      const look = lookAt(before, { start: 9, doneShown: false, overChain: before.on === true, scale: 0.5 });
      expect(focusWanted(look, 1)).toBe(true);
      expect(look.look?.overChain).toBe(before.on === true);
      expect(leave(startAt(look, 11))).toEqual(before);
      const again = lookAt(look, { start: 12, doneShown: true, overChain: true, scale: 1 });
      expect(again.look).toEqual({ start: 12, doneShown: true, overChain: before.on === true, scale: 0.5 });
    }
  });
});

describe('focusChain', () => {
  it('takes everything before and after the card, and folds the rest with its cards and links', () => {
    const cards = [...items(1, 2, 3, 4, 5, 8, 9), workItem(6, { points: 3 }), workItem(7, { points: 2 })];
    const links: Array<[number, number]> = [
      [1, 2],
      [2, 3],
      [4, 3],
      [5, 4],
      [6, 7],
    ];
    const f = focusOf(cards, links, { start: 2 });
    expect(ids(f)).toEqual([1, 2, 3]);
    expect(f?.folds.map((g) => [g.start.id, g.cards, g.points, g.waves, g.links, g.toChain])).toEqual([
      [6, 2, 5, 2, 1, 0],
      [5, 2, 0, 2, 1, 1],
    ]);
    expect(f?.loose).toEqual({ cards: 2, toChain: 0 });
    expect(f?.hidden.get(3)).toEqual({ done: 0, filtered: 0, folded: 1 });
    expect(f?.rank).toBe(1);
  });

  it('starts with the chain over the most waves, then the most points', () => {
    const links: Array<[number, number]> = [
      [1, 2],
      [3, 4],
      [5, 6],
      [6, 7],
    ];
    const cards = [...items(1, 2, 4, 5, 6, 7), workItem(3, { points: 8 })];
    const f = focusOf(cards, links);
    expect(f?.start.id).toBe(5);
    expect(f?.folds.map((g) => g.start.id)).toEqual([3, 1]);
    expect(focusOf(cards, links, { start: 1 })?.rank).toBe(3);
  });

  it('keeps a cycle in one chain, with what waits on it', () => {
    const f = focusOf(
      items(1, 2, 3, 4),
      [
        [1, 2],
        [2, 1],
        [2, 3],
      ],
      { start: 3 },
    );
    expect(ids(f)).toEqual([1, 2, 3]);
    expect(f?.waves).toBe(0);
    expect(f?.loose.cards).toBe(1);
  });

  it('does not follow a link to a finished item, but counts it on the card', () => {
    const cards = [workItem(1, done), ...items(2, 3, 4)];
    const links: Array<[number, number]> = [
      [1, 2],
      [2, 3],
      [1, 4],
    ];
    const f = focusOf(cards, links);
    expect(ids(f)).toEqual([2, 3]);
    expect(f?.hidden.get(2)).toEqual({ done: 1, filtered: 0, folded: 0 });
    expect(f?.loose.cards).toBe(1);
    expect(ids(focusOf(cards, links, { showDone: true, start: 2 }))).toEqual([1, 2, 3]);
  });

  it('judges a link through a task by that task, not by its story', () => {
    const task = (id: number, parent: number, over: Partial<WorkItem> = {}): WorkItem =>
      workItem(id, { item_type: 'Task', parent, ...over });
    const cards = [...items(1, 2, 3), workItem(4, done), task(11, 1, done), task(12, 1), task(14, 4)];
    const f = focusOf(
      cards,
      [
        [11, 2],
        [12, 3],
        [14, 1],
      ],
      { start: 1 },
    );
    expect(ids(f)).toEqual([1, 3]);
    expect(f?.away).toEqual({ filtered: 0, done: 1, links: 1 });
    expect(f?.hidden.get(1)).toEqual({ done: 1, filtered: 0, folded: 1 });
    expect(f?.loose).toEqual({ cards: 1, toChain: 1 });
  });

  it('follows the chain through a filtered card and says that it is hidden', () => {
    const links: Array<[number, number]> = [
      [1, 2],
      [2, 3],
      [5, 6],
    ];
    const f = focusOf(items(1, 2, 3, 5, 6), links, { start: 1, filteredOut: [2, 6] });
    expect(ids(f)).toEqual([1, 3]);
    expect(f?.away).toEqual({ filtered: 1, done: 0, links: 2 });
    expect(f?.hidden.get(1)).toEqual({ done: 0, filtered: 1, folded: 0 });
    expect(f?.folds.map((g) => [g.start.id, g.cards, g.links])).toEqual([[5, 1, 1]]);
    expect(f?.filtered).toEqual({ cards: 1, links: 0 });
  });

  it('stays on the chosen chain while a filter hides the chosen card, or all of it', () => {
    const links: Array<[number, number]> = [
      [1, 2],
      [2, 3],
      [5, 6],
      [6, 7],
      [7, 8],
    ];
    const cards = items(1, 2, 3, 5, 6, 7, 8);
    const f = focusOf(cards, links, { start: 2, filteredOut: [2] });
    expect([f?.start.id, ids(f), f?.away]).toEqual([2, [1, 3], { filtered: 1, done: 0, links: 2 }]);
    expect(focusOf(cards, links, { start: 2, filteredOut: [1, 2, 3] })?.away).toEqual({
      filtered: 3,
      done: 0,
      links: 2,
    });
    expect(focusOf(cards, links, { start: 99 })?.start.id).toBe(5);
    expect(focusOf(cards, links, { start: 2, filteredOut: cards.map((c) => c.id) })).toBeNull();
  });

  it('picks the chain with more points inside one group', () => {
    const cards = [...items(1, 3), workItem(2, { points: 100 })];
    const f = focusOf(cards, [
      [1, 3],
      [2, 3],
    ]);
    expect(f?.start.id).toBe(2);
  });

  it('starts behind a cycle by points, then by the lowest ID, when nothing in the group has a wave', () => {
    const links: Array<[number, number]> = [
      [6, 5],
      [5, 6],
      [6, 9],
      [4, 3],
      [3, 4],
      [4, 9],
    ];
    const cards = (points: number): WorkItem[] => [...items(3, 4, 6, 9), workItem(5, { points })];
    const f = focusOf(cards(8), links);
    expect([f?.start.id, ids(f), f?.points, f?.waves]).toEqual([5, [5, 6, 9], 8, 0]);
    expect(f?.folds.map((g) => [g.start.id, g.cards, g.links, g.toChain])).toEqual([[3, 2, 2, 1]]);
    expect(focusOf(cards(0), links)?.start.id).toBe(3);
    expect(focusOf([...cards(8), workItem(7)], [...links, [7, 3]])?.start.id).toBe(7);
  });

  it('counts the waves and points that a start reaches, not its longest path', () => {
    const points = (list: Array<[number, number]>): WorkItem[] => list.map(([id, p]) => workItem(id, { points: p }));
    const branches = focusOf(
      points([
        [1, 5],
        [2, 4],
        [3, 3],
        [4, 1],
        [5, 1],
        [6, 1],
      ]),
      [
        [4, 5],
        [5, 6],
        [1, 2],
        [2, 6],
        [1, 3],
      ],
    );
    expect([branches?.start.id, branches?.points]).toEqual([1, 13]);
    const f = focusOf(
      items(1, 2, 3, 4, 5, 6, 7),
      [
        [1, 2],
        [2, 3],
        [3, 4],
        [5, 6],
        [6, 4],
      ],
      { filteredOut: [2, 3, 4] },
    );
    expect([f?.start.id, f?.waves]).toEqual([5, 2]);
  });

  it('starts where trying every card would', () => {
    let seed = 5;
    const next = (n: number): number => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return Math.floor((seed / 4294967296) * n);
    };
    for (let round = 0; round < 1500; round += 1) {
      const size = 2 + next(14);
      const cards = Array.from({ length: size }, (_, i) => workItem(i + 1, { points: next(4) }));
      const links = Array.from({ length: next(size * 2) }, (): [number, number] => [1 + next(size), 1 + next(size)]);
      const down = links.map(([a, b]): [number, number] => (round % 2 === 0 && a > b ? [b, a] : [a, b]));
      const input = inputOf(cards, down, { filteredOut: cards.map((c) => c.id).filter(() => next(5) === 0) });
      const linked = new Set(input.ordering.flat());
      const tried = cards
        .filter((c) => linked.has(c.id) && input.visible(c.id))
        .map((c) => {
          const below = [c.id];
          for (const id of below)
            for (const [a, b] of input.ordering) if (a === id && !below.includes(b)) below.push(b);
          const seen = below.filter(input.visible);
          const waves = new Set(seen.flatMap((id) => input.waves.get(id) ?? [])).size;
          return { id: c.id, waves, points: seen.reduce((n, id) => n + (cards[id - 1]?.points ?? 0), 0) };
        });
      tried.sort((a, b) => b.waves - a.waves || b.points - a.points || a.id - b.id);
      expect(focusChain(input)?.start.id, JSON.stringify(down)).toBe(tried[0]?.id);
    }
  });

  it('compares more equally long chains than fit in one pass', () => {
    const roots = Array.from({ length: 70 }, (_, i) => i + 1);
    const links = roots.flatMap((id): Array<[number, number]> => [
      [id, 100 + id],
      [100 + id, 200],
      [200, 201],
    ]);
    const cards = [
      ...items(...roots, 200, 201),
      ...roots.map((id) => workItem(100 + id, { points: id === 67 ? 9 : 5 })),
    ];
    const f = focusOf(cards, links);
    expect([f?.start.id, ids(f), f?.points, f?.waves]).toEqual([67, [67, 167, 200, 201], 9, 4]);
    expect(f?.folds.length).toBe(69);
    expect(f?.folds[0]?.start.id).toBe(1);
  });

  it('counts every loaded card and every link that orders the cards exactly once', () => {
    let seed = 7;
    const next = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    for (let round = 0; round < 400; round += 1) {
      const size = 2 + next(14);
      const all = Array.from({ length: size }, (_, i) => workItem(i + 1, next(4) === 0 ? done : { points: next(4) }));
      const tasks = all.map((c) =>
        workItem(100 + c.id, { item_type: 'Task', parent: c.id, ...(next(3) === 0 ? done : {}) }),
      );
      const end = (): number => 1 + next(size) + (next(3) === 0 ? 100 : 0);
      const links = Array.from({ length: next(size * 2) }, (): [number, number] => [end(), end()]);
      const input = inputOf([...all, ...tasks], links, {
        showDone: next(3) === 0,
        filteredOut: all.map((c) => c.id).filter(() => next(4) === 0),
        ...(next(2) === 0 ? { start: 1 + next(size) } : {}),
      });
      const f = focusChain(input);
      if (!f) continue;
      const sum = (of: 'cards' | 'links' | 'toChain'): number => f.folds.reduce((n, g) => n + g[of], 0);
      const { visible, ordering, edges } = input;
      const between = edges.filter((e) => e.every((id) => visible(id)) && f.shown.has(e[0]) !== f.shown.has(e[1]));
      const satisfied = between.filter((e) => !ordering.includes(e)).length;
      const drawn = ordering.filter((e) => e.every((id) => f.shown.has(id))).length;
      expect(f.cards + f.away.filtered + sum('cards') + f.loose.cards + f.filtered.cards).toBe(f.total);
      expect(drawn + f.away.links + sum('links') + sum('toChain') + f.loose.toChain + f.filtered.links).toBe(
        ordering.length + satisfied,
      );
    }
  });

  it('has nothing to show without a link that orders the cards', () => {
    expect(focusOf([workItem(1, done), ...items(2)], [[1, 2]])).toBeNull();
  });
});
