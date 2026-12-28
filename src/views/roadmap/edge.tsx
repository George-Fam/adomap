import { ChevronLeftRegular, ChevronRightRegular } from '@fluentui/react-icons';
import { useCallback, useLayoutEffect, useState, useSyncExternalStore, type RefObject } from 'react';

export const showBarText = (first: string, last: string): string =>
  first === last ? `Show bar in ${first}` : `Show bar from ${first} to ${last}`;

type Range = readonly [number, number];

// Where a card's bar is, in pixels from the end of the pinned label column.
export interface Spot {
  bar: Range;
  name: string;
  title: string;
  // What else the row draws there, which the button must not cover.
  marks: readonly Range[];
}

interface Edge {
  side: 'left' | 'right';
  inset: number;
  name: string;
  title: string;
}

// As wide as .rm-edge can get, with the space around it.
const ROOM = 128;
const GAP = 4;
// Each change makes the browser paint the board again, which is slow with thousands of rows. So while it scrolls up or
// down the buttons change at most this often, and far enough ahead (rootMargin) not to be seen late.
const EVERY_MS = 150;
const ROWS = '.rm-card, .ln-card';
const BAR = '.rm-bar, .ln-bar, .rm-hatch';

// Scrolls past the pinned label column, so that the bar is not hidden under it.
export function showBar(scroll: HTMLElement, row: HTMLElement): void {
  const bar = row.querySelector<HTMLElement>(BAR);
  const label = row.querySelector<HTMLElement>('.rm-label, .ln-labelcell');
  if (!bar || !label) return;
  const s = scroll.getBoundingClientRect();
  const b = bar.getBoundingClientRect();
  const left = s.left + label.offsetWidth;
  if (b.left < left || b.right > s.left + scroll.clientWidth) scroll.scrollLeft += b.left - left - 24;
}

function edgeOf({ bar, name, title, marks }: Spot, from: number, to: number): Edge | null {
  const side = bar[1] - from < GAP ? 'left' : to - bar[0] < GAP ? 'right' : null;
  if (side === null) return null;
  const left = side === 'left';
  let at = left ? from + GAP : to - GAP;
  let moved = false;
  for (const [a, b] of [...marks].sort((x, y) => (left ? x[0] - y[0] : y[1] - x[1]))) {
    if (left ? b <= at || a >= at + ROOM : a >= at || b <= at - ROOM) continue;
    at = left ? b + GAP : a - GAP;
    moved = true;
  }
  if (moved && (left ? at + ROOM > to : at - ROOM < from)) return null;
  return { side, inset: Math.round(left ? at - from : to - at), name, title };
}

export type Edges = ReturnType<typeof createEdges>;

function createEdges() {
  const edges = new Map<number, Edge>();
  const listeners = new Map<number, () => void>();
  // Only rows in view are worked out: a big project has thousands, and all of them scroll sideways together.
  const inView = new Map<number, HTMLElement>();
  // Rows that left the view: their buttons would be out of date when they come back.
  const gone = new Map<number, HTMLElement>();
  let scroll: HTMLElement | null = null;
  let spotOf: (id: number) => Spot | null = () => null;

  const set = (id: number, row: HTMLElement, next: Edge | null): void => {
    const old = edges.get(id);
    if (
      old?.side === next?.side &&
      old?.inset === next?.inset &&
      old?.name === next?.name &&
      old?.title === next?.title
    )
      return;
    if (next) edges.set(id, next);
    else {
      // The button goes away: its focus, or its place as the board's Tab stop, passes to the bar.
      const button = row.querySelector<HTMLElement>('.rm-edge');
      const bar = row.querySelector<HTMLElement>(BAR);
      if (button && button === document.activeElement) bar?.focus({ preventScroll: true });
      else if (button?.tabIndex === 0) bar?.setAttribute('tabindex', '0');
      edges.delete(id);
    }
    listeners.get(id)?.();
  };
  const check = (): void => {
    for (const [id, row] of gone) if (!inView.has(id)) set(id, row, null);
    gone.clear();
    if (!scroll || inView.size === 0) return;
    const from = scroll.scrollLeft;
    const label = scroll.querySelector<HTMLElement>('.rm-label, .ln-labelcell')?.offsetWidth ?? 0;
    const to = from + scroll.clientWidth - label;
    for (const [id, row] of inView) {
      const spot = spotOf(id);
      set(id, row, spot && edgeOf(spot, from, to));
    }
  };

  return {
    get: (id: number): Edge | undefined => edges.get(id),
    listen(id: number, on: () => void): () => void {
      listeners.set(id, on);
      return () => {
        if (listeners.get(id) === on) listeners.delete(id);
      };
    },
    check,
    use(next: typeof spotOf): void {
      spotOf = next;
      check();
    },
    attach(el: HTMLElement): () => void {
      scroll = el;
      const mounted = new Map([...el.querySelectorAll<HTMLElement>(ROWS)].map((r) => [Number(r.dataset['id']), r]));
      // Rows still on the board stay known, so that new data or a resize moves their buttons before the next paint.
      for (const [id, row] of inView) if (mounted.get(id) !== row) inView.delete(id);
      for (const id of edges.keys()) if (!mounted.has(id)) edges.delete(id);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const rows = new IntersectionObserver(
        (seen) => {
          for (const { target, isIntersecting } of seen) {
            const id = Number((target as HTMLElement).dataset['id']);
            if (isIntersecting) inView.set(id, target as HTMLElement);
            else if (inView.get(id) === target) {
              inView.delete(id);
              gone.set(id, target as HTMLElement);
            }
          }
          if (timer !== undefined) return;
          check();
          timer = setTimeout(() => {
            timer = undefined;
            check();
          }, EVERY_MS);
        },
        { root: el, rootMargin: '600px 0px' },
      );
      for (const r of mounted.values()) rows.observe(r);
      const size = new ResizeObserver(check);
      size.observe(el);
      // Up and down, only the observer has news.
      let left = el.scrollLeft;
      const onScroll = (): void => {
        if (el.scrollLeft === left) return;
        left = el.scrollLeft;
        check();
      };
      el.addEventListener('scroll', onScroll, { passive: true });
      return () => {
        rows.disconnect();
        clearTimeout(timer);
        size.disconnect();
        el.removeEventListener('scroll', onScroll);
        scroll = null;
      };
    },
  };
}

// `rows` changes when the board mounts other rows.
export function useEdges(
  scroller: RefObject<HTMLElement | null>,
  rows: unknown,
  spotOf: (id: number) => Spot | null,
): Edges {
  const [edges] = useState(createEdges);
  useLayoutEffect(() => {
    if (scroller.current) return edges.attach(scroller.current);
  }, [edges, scroller, rows]);
  // No dependency list: zoom, filters and new data all move bars.
  useLayoutEffect(() => edges.use(spotOf));
  return edges;
}

export function EdgeButton({ id, edges }: { id: number; edges: Edges }) {
  const edge = useSyncExternalStore(
    useCallback((on: () => void) => edges.listen(id, on), [edges, id]),
    () => edges.get(id),
    // Rendered to static markup, nothing scrolls.
    () => undefined,
  );
  if (!edge) return null;
  const left = edge.side === 'left';
  return (
    <button
      type="button"
      className={`rm-edge rm-edge-${edge.side}`}
      // The board has one Tab stop, and useBoardKeys moves it.
      tabIndex={-1}
      title={edge.title}
      aria-label={edge.title}
      style={left ? { left: `calc(var(--rm-label) + ${edge.inset}px)` } : { right: `${edge.inset}px` }}
      onClick={(e) => {
        const row = e.currentTarget.closest<HTMLElement>(ROWS);
        const scroll = row?.closest<HTMLElement>('.rm-scroll');
        if (!row || !scroll) return;
        showBar(scroll, row);
        row.querySelector<HTMLElement>(BAR)?.focus({ preventScroll: true });
      }}
    >
      {left && <ChevronLeftRegular />}
      <span>{edge.name}</span>
      {!left && <ChevronRightRegular />}
    </button>
  );
}
