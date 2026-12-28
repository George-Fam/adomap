import { useCallback, type RefObject } from 'react';
import { useBoardKeys } from '../shared/boardKeys';
import { PAD, type WaveLayout } from './layout';

interface Spot {
  key: string;
  x: number;
  y: number;
}

const cardKey = (id: number | string): string => `card ${id}`;
const laneKey = (lane: number | string): string => `lane ${lane}`;
const LABEL_X = -1;

function nearest(spots: readonly Spot[], x: number | undefined, y: number): Spot | undefined {
  const column = spots.filter((s) => s.x === x);
  // The label of the row the card is in, not the closest label.
  if (x === LABEL_X) return column.filter((s) => s.y <= y).pop();
  return column.reduce<Spot | undefined>(
    (best, s) => (best && Math.abs(best.y - y) <= Math.abs(s.y - y) ? best : s),
    undefined,
  );
}

// A wave with many cards is drawn as several columns: each one counts as a column here, as on screen.
function spotAfterKey(l: WaveLayout, from: string, key: string, ctrl: boolean): string | undefined {
  const cards = [...l.cards]
    .map(([id, p]): Spot => ({ key: cardKey(id), ...p }))
    .sort((a, b) => a.y - b.y || a.x - b.x);
  const spots = [...l.lanes.map((b): Spot => ({ key: laneKey(b.lane), x: LABEL_X, y: b.top + PAD })), ...cards];
  const at = spots.find((s) => s.key === from);
  if (!at) return undefined;
  if (ctrl) return (key === 'Home' ? cards[0] : cards[cards.length - 1])?.key;
  const column = spots.filter((s) => s.x === at.x);
  const i = column.indexOf(at);
  const xs = [...new Set(spots.map((s) => s.x))].sort((a, b) => a - b);
  const k = xs.indexOf(at.x);
  switch (key) {
    case 'ArrowUp':
      return column[i - 1]?.key;
    case 'ArrowDown':
      return column[i + 1]?.key;
    case 'Home':
      return nearest(spots, xs[1], at.y)?.key;
    case 'End':
      return nearest(spots, xs[xs.length - 1], at.y)?.key;
    case 'ArrowLeft':
      return nearest(spots, xs[k - 1], at.y)?.key;
    default: {
      if (at.x !== LABEL_X) return nearest(spots, xs[k + 1], at.y)?.key;
      const end = column[i + 1]?.y ?? Infinity;
      const row = cards.filter((c) => c.y >= at.y && c.y < end);
      return row.sort((a, b) => a.x - b.x || a.y - b.y)[0]?.key;
    }
  }
}

const EDGE = 4;

export function useWaveKeys(
  view: RefObject<HTMLElement | null>,
  board: RefObject<HTMLElement | null>,
  layout: WaveLayout,
  selected: number | null,
) {
  const items = useCallback(
    (root: HTMLElement) => [
      ...root.querySelectorAll<HTMLElement>('.wv-card'),
      ...root.querySelectorAll<HTMLElement>('button.wv-lane-inner'),
    ],
    [],
  );
  const keyOf = (el: HTMLElement): string =>
    el.dataset['id'] === undefined ? laneKey(el.dataset['lane'] ?? '') : cardKey(el.dataset['id']);
  return useBoardKeys({
    root: view,
    scroller: board,
    selected,
    items,
    main: (el) => el,
    replaces: (gone, by) => 'id' in gone.dataset === 'id' in by.dataset,
    next: (from, key, ctrl) => {
      const to = spotAfterKey(layout, keyOf(from), key, ctrl);
      return (view.current && items(view.current).find((el) => keyOf(el) === to)) ?? null;
    },
    area: (el) => {
      const r = el.getBoundingClientRect();
      const rect = { top: r.top - EDGE, bottom: r.bottom + EDGE, left: r.left - EDGE, right: r.right + EDGE };
      return { rect, top: 0, left: el.dataset['id'] === undefined ? null : 0 };
    },
  });
}
