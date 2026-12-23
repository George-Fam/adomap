import { describe, expect, it } from 'vitest';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workItem } from '../../testing/workItem';
import { CARD_H, CARD_W, PAD, layoutWaves, type Edge, type WaveInput } from './layout';
import { fitScale, scrollAfterZoom } from './viewport';

function card(id: number, rank: number | null = null): WorkItem {
  return workItem(id, { title: `Card ${id}`, item_type: 'T', state: 'S', rank });
}

function input(over: Partial<WaveInput>): WaveInput {
  return { lanes: [], waves: new Map(), edges: [], visible: () => true, showUnlinked: true, ...over };
}

describe('layoutWaves', () => {
  const edges: Edge[] = [
    [1, 2],
    [2, 3],
    [5, 6],
    [6, 5],
    [6, 7],
  ];
  const waves = new Map([
    [1, 0],
    [2, 1],
    [3, 2],
    [4, 0],
  ]);
  const lanes = [
    { key: 10, cards: [card(1), card(2), card(3)] },
    { key: null, cards: [card(4), card(5), card(6), card(7)] },
  ];

  it('puts cards in wave columns and a trailing column for cycles', () => {
    const l = layoutWaves(input({ lanes, waves, edges }));
    expect(l.columns.map((c) => c.wave)).toEqual([0, 1, 2, null]);
    const x = (id: number): number | undefined => l.cards.get(id)?.x;
    expect(x(1)).toBe(PAD);
    expect(x(2)).toBe(l.columns[1]?.x);
    expect(x(4)).toBe(PAD);
    expect(x(5)).toBe(l.columns[3]?.x);
    expect(x(7)).toBe(l.columns[3]?.x);
    expect(l.lanes.map((b) => b.lane)).toEqual([0, 1]);
    expect(l.lanes[0]?.top).toBe(0);
    expect(l.unlinked).toBe(1);
  });

  it('leaves out unlinked cards and lanes with no shown card', () => {
    const l = layoutWaves(input({ lanes, waves, edges, showUnlinked: false, visible: (id) => id < 4 }));
    expect(l.cards.has(4)).toBe(false);
    expect(l.lanes.map((b) => b.lane)).toEqual([0]);
    expect(l.columns.map((c) => c.wave)).toEqual([0, 1, 2]);
    expect(l.columns.map((c) => c.count)).toEqual([1, 1, 1]);
  });

  it('counts the matching cards that are hidden only for having no links', () => {
    const only4 = { lanes, waves, edges, visible: (id: number) => id === 4 };
    const l = layoutWaves(input({ ...only4, showUnlinked: false }));
    expect([l.cards.size, l.hiddenUnlinked]).toEqual([0, 1]);
    expect(layoutWaves(input({ ...only4, showUnlinked: true })).hiddenUnlinked).toBe(0);
  });

  it('splits a tall cell into sub-columns and sizes the lane by the stack', () => {
    const many = Array.from({ length: 10 }, (_, i) => card(100 + i));
    const l = layoutWaves(input({ lanes: [{ key: 1, cards: many }], waves: new Map(many.map((c) => [c.id, 0])) }));
    expect(l.columns[0]?.subs).toBe(2);
    expect(l.columns[0]?.width).toBeGreaterThan(2 * CARD_W);
    const xs = new Set([...l.cards.values()].map((p) => p.x));
    expect(xs.size).toBe(2);
    expect(l.lanes[0]?.height).toBe(5 * CARD_H + 4 * 6 + 2 * PAD);
  });

  it('orders a cell by the height of its predecessors, then rank', () => {
    const cs = [card(1, 1), card(2, 2), card(3), card(4)];
    const l = layoutWaves(
      input({
        lanes: [{ key: 1, cards: cs }],
        waves: new Map([
          [1, 0],
          [2, 0],
          [3, 1],
          [4, 1],
        ]),
        edges: [
          [2, 3],
          [1, 4],
        ],
      }),
    );
    const y = (id: number): number => l.cards.get(id)?.y ?? NaN;
    expect(y(1)).toBeLessThan(y(2));
    expect(y(4)).toBeLessThan(y(3));
  });
});

describe('viewport', () => {
  it('keeps the point under the cursor when zooming', () => {
    const s = scrollAfterZoom({ left: 100, top: 40 }, 1, 2, 50, 60);
    expect(s.left + 50).toBe(300);
    expect(s.top + 60).toBe(200);
    expect(scrollAfterZoom({ left: 0, top: 0 }, 2, 1, 10, 10)).toEqual({ left: 0, top: 0 });
  });
  it('fits the board, never above scale 1', () => {
    expect(fitScale(1000, 500, 2000, 500)).toBe(0.5);
    expect(fitScale(1000, 500, 100, 100)).toBe(1);
  });
});
