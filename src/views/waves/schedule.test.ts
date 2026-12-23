import { describe, expect, it } from 'vitest';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { buildMap, historicalOrder } from '../../domain/mapModel';
import { openEdges } from '../../domain/workspace';
import { workItem } from '../../testing/workItem';
import type { Edge } from './layout';
import { scheduleWaves, type ScheduleInput, type WaveCap } from './schedule';

interface Opts {
  points?: number | null;
  priority?: number | null;
  rank?: number | null;
  done?: boolean;
}

function card(id: number, o: Opts = {}): WorkItem {
  return workItem(id, {
    title: `Card ${id}`,
    item_type: 'T',
    state: o.done ? 'Closed' : 'New',
    state_category: o.done ? 'completed' : 'proposed',
    points: o.points ?? null,
    priority: o.priority ?? null,
    rank: o.rank ?? null,
  });
}

const isDone = (it: WorkItem): boolean => it.state_category === 'completed' || it.state_category === 'removed';

function earliest(ids: number[], edges: readonly Edge[]): Map<number, number> {
  const w = new Map<number, number>();
  const pending = new Set(ids);
  while (pending.size > 0) {
    for (const id of [...pending]) {
      const ps = edges.filter(([, s]) => s === id).map(([p]) => p);
      if (ps.every((p) => w.has(p))) {
        w.set(
          id,
          ps.reduce((m, p) => Math.max(m, (w.get(p) ?? 0) + 1), 0),
        );
        pending.delete(id);
      }
    }
  }
  return w;
}

function run(cards: WorkItem[], edges: Edge[], cap: WaveCap, over: Partial<ScheduleInput> = {}) {
  return scheduleWaves({
    waves: earliest(
      cards.map((c) => c.id),
      edges,
    ),
    edges,
    items: new Map(cards.map((c) => [c.id, c])),
    isDone,
    cap,
    ...over,
  });
}

const wavesOf = (m: ReadonlyMap<number, number>): Record<number, number> => Object.fromEntries(m);

describe('scheduleWaves', () => {
  it('returns the earliest-start waves unchanged when unlimited', () => {
    const cards = [card(1), card(2), card(3), card(4)];
    const edges: Edge[] = [
      [1, 3],
      [2, 3],
    ];
    const base = earliest([1, 2, 3, 4], edges);
    const s = scheduleWaves({
      waves: base,
      edges,
      items: new Map(cards.map((c) => [c.id, c])),
      isDone,
      cap: { unit: 'none', limit: 1 },
    });
    expect(s.waves).toBe(base);
    expect(s.deferred.size).toBe(0);
    expect(s.unestimatedCost).toBeNull();
  });

  it('caps by card count, spilling into later waves', () => {
    const cards = [card(1), card(2), card(3), card(4), card(5)];
    const s = run(cards, [[1, 5]], { unit: 'cards', limit: 2 });
    expect(wavesOf(s.waves)).toEqual({ 1: 0, 2: 0, 3: 1, 4: 1, 5: 2 });
    expect(wavesOf(s.deferred)).toEqual({ 3: 0, 4: 0, 5: 1 });
  });

  it('caps by points and fills a gap with a smaller card', () => {
    const cards = [card(1, { points: 3 }), card(2, { points: 3 }), card(3, { points: 1 })];
    const s = run(cards, [], { unit: 'points', limit: 4 });
    expect(wavesOf(s.waves)).toEqual({ 1: 0, 2: 1, 3: 0 });
    expect(wavesOf(s.deferred)).toEqual({ 2: 0 });
  });

  it('counts a card without points as the mean of the open cards with points', () => {
    const cards = [card(1, { points: 2 }), card(2, { points: 4 }), card(3), card(4, { points: 100, done: true })];
    const s = run(cards, [], { unit: 'points', limit: 5 });
    expect(s.unestimatedCost).toBe(3);
    expect(s.unestimated).toBe(1);
    expect(wavesOf(s.waves)).toEqual({ 1: 0, 2: 1, 3: 0, 4: 0 });
  });

  it('counts a card without points as 1 when no card has points', () => {
    const s = run([card(1), card(2), card(3)], [], { unit: 'points', limit: 2 });
    expect(s.unestimatedCost).toBe(1);
    expect(wavesOf(s.waves)).toEqual({ 1: 0, 2: 0, 3: 1 });
  });

  it('places a card larger than the limit alone in its wave', () => {
    const cards = [card(1, { points: 10, priority: 1 }), card(2, { points: 1 }), card(3, { points: 20 })];
    const s = run(cards, [], { unit: 'points', limit: 5 });
    expect(wavesOf(s.waves)).toEqual({ 1: 0, 2: 1, 3: 2 });
  });

  it('does not let done cards take capacity', () => {
    const cards = [card(1, { done: true }), card(2, { done: true }), card(3), card(4)];
    const s = run(cards, [], { unit: 'cards', limit: 1 });
    expect(wavesOf(s.waves)).toEqual({ 1: 0, 2: 0, 3: 0, 4: 1 });
    expect(s.deferred.has(1)).toBe(false);
  });

  describe('on the open links of a map', () => {
    const profile = {
      levels: [
        { name: 'Features', types: ['Feature'] },
        { name: 'Stories', types: ['T'] },
        { name: 'Tasks', types: ['Task'] },
      ],
      hidden_types: [],
      hidden_states: [],
    } as unknown as Profile;
    const task = (id: number, parent: number, over: Partial<WorkItem> = {}): WorkItem =>
      workItem(id, { item_type: 'Task', parent, ...over });
    const schedule = (items: WorkItem[], pairs: Array<[number, number]>, cap: WaveCap) => {
      const dependencies = pairs.map(([predecessor, successor]) => ({ predecessor, successor }));
      const m = buildMap({ items, dependencies, iterations: [] } as unknown as Snapshot, profile);
      const cards = items.filter((it) => it.item_type === 'T');
      const s = scheduleWaves({
        waves: m.waves ?? new Map(),
        edges: openEdges(m),
        items: new Map(cards.map((c) => [c.id, c])),
        isDone,
        cap,
      });
      return { waves: wavesOf(s.waves), deferred: wavesOf(s.deferred), cycles: m.cycles };
    };

    it.each(['completed', 'removed'] as const)(
      'does not let a %s predecessor delay or defer a card',
      (state_category) => {
        const items = [{ ...card(1), state_category }, card(2), card(3), card(4)];
        const pairs: Array<[number, number]> = [
          [1, 2],
          [2, 3],
          [1, 4],
        ];
        for (const unit of ['cards', 'points'] as const) {
          expect(schedule(items, pairs, { unit, limit: 2 })).toMatchObject({
            waves: { 1: 0, 2: 0, 3: 1, 4: 0 },
            deferred: {},
          });
          expect(schedule(items, pairs, { unit, limit: 1 })).toMatchObject({
            waves: { 1: 0, 2: 0, 3: 1, 4: 2 },
            deferred: { 4: 0 },
          });
        }
      },
    );

    it.each([
      { unit: 'none', limit: 0 },
      { unit: 'cards', limit: 1 },
    ] as const)('follows the linked items, not their cards (limit: $unit)', (cap) => {
      const doneTask = { state_category: 'completed' } as const;
      const two = (first: WorkItem, ...tasks: WorkItem[]): WorkItem[] => [first, card(2), ...tasks];
      const pair: Array<[number, number]> = [[11, 2]];
      const late = cap.unit === 'none' ? 0 : 1;
      expect(schedule(two(card(1), task(11, 1, doneTask)), pair, cap).waves).toEqual({ 1: 0, 2: late });
      expect(schedule(two(card(1, { done: true }), task(11, 1)), pair, cap)).toMatchObject({
        waves: { 1: 0, 2: 1 },
        deferred: {},
      });
      const loop = schedule(two(card(1), task(11, 1, doneTask)), [...pair, [2, 1]], cap);
      expect(loop).toEqual({ waves: { 1: 1, 2: 0 }, deferred: {}, cycles: [] });
    });
  });

  it('counts finished work in the historical order, without letting it use capacity', () => {
    const cards = [
      card(1, { done: true }),
      card(2, { done: true }),
      card(3),
      card(4),
      card(5),
      card(6, { done: true }),
    ];
    const edges: Edge[] = [
      [1, 2],
      [2, 3],
      [2, 4],
      [5, 6],
      [6, 5],
    ];
    const order = historicalOrder({
      groupLevel: 0,
      cardLevel: 0,
      columns: [],
      groups: [{ item: null, cells: [cards] }],
      waves: null,
      cycles: [],
      edges,
      openLinks: [],
    });
    expect(wavesOf(order.waves)).toEqual({ 1: 0, 2: 1, 3: 2, 4: 2 });
    expect(order.cycles).toEqual([[5, 6]]);
    const s = scheduleWaves({
      waves: order.waves,
      edges,
      items: new Map(cards.map((c) => [c.id, c])),
      isDone,
      cap: { unit: 'cards', limit: 1 },
    });
    expect(wavesOf(s.waves)).toEqual({ 1: 0, 2: 1, 3: 2, 4: 3 });
    expect(wavesOf(s.deferred)).toEqual({ 4: 2 });
  });

  it('does not let non-counted cards take capacity', () => {
    const s = run([card(1), card(2), card(3)], [], { unit: 'cards', limit: 1 }, { counts: (id) => id !== 1 });
    expect(wavesOf(s.waves)).toEqual({ 1: 0, 2: 0, 3: 1 });
  });

  it('breaks ties by open successor chain, then priority, then rank, then id', () => {
    const cards = [
      card(10, { priority: 4 }),
      card(11),
      card(12),
      card(20, { priority: 4 }),
      card(21),
      card(22, { done: true }),
      card(30, { priority: 1 }),
      card(31, { priority: 2, rank: 5 }),
      card(32, { priority: 2, rank: 1 }),
      card(33, { priority: 2 }),
      card(34),
      card(35),
    ];
    const edges: Edge[] = [
      [10, 11],
      [11, 12],
      [20, 21],
      [20, 22],
    ];
    const s = run(cards, edges, { unit: 'cards', limit: 1 });
    const first = [10, 20, 30, 31, 32, 33, 34, 35].sort((a, b) => (s.waves.get(a) ?? 0) - (s.waves.get(b) ?? 0));
    expect(first).toEqual([10, 20, 30, 32, 31, 33, 34, 35]);
    expect(s.waves.get(10)).toBe(0);
    expect(s.waves.get(20)).toBe(1);
    const open = cards.filter((c) => !isDone(c));
    const perWave = new Map<number, number>();
    for (const c of open) perWave.set(s.waves.get(c.id) ?? -1, (perWave.get(s.waves.get(c.id) ?? -1) ?? 0) + 1);
    expect(Math.max(...perWave.values())).toBe(1);
  });

  it('keeps dependency order and leaves cards without a base wave out', () => {
    const cards = [card(1), card(2), card(3), card(5), card(6)];
    const edges: Edge[] = [
      [1, 2],
      [2, 3],
      [5, 6],
      [6, 5],
    ];
    const s = scheduleWaves({
      waves: new Map([
        [1, 0],
        [2, 1],
        [3, 2],
      ]),
      edges,
      items: new Map(cards.map((c) => [c.id, c])),
      isDone,
      cap: { unit: 'cards', limit: 1 },
    });
    expect(wavesOf(s.waves)).toEqual({ 1: 0, 2: 1, 3: 2 });
    expect(s.deferred.size).toBe(0);
  });
});
