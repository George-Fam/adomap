import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { flushSync } from 'react-dom';

// A Fluent DataGrid that draws only the rows in sight. The box marked with this attribute scrolls, with a sticky
// header in each grid, and can hold more than one grid.
export const SCROLL_BOX = { 'data-scroll-box': '' };
const boxOf = (el: Element | null): HTMLElement | null => el?.closest<HTMLElement>('[data-scroll-box]') ?? null;

const HEAD = '[role="columnheader"]';
const headOf = (grid: Element | null): HTMLElement | null =>
  grid?.querySelector(HEAD)?.closest<HTMLElement>('[role="rowgroup"]') ?? null;

// Where the first row is, measured from the first place in the box that the sticky header does not cover.
function rowsTop(rows: Element, box: HTMLElement): number {
  const head = headOf(rows.closest('[role="grid"]'))?.offsetHeight ?? 0;
  return rows.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientTop - head;
}

interface ListOuterProps {
  children?: ReactNode;
  onScroll: (e: { currentTarget: Pick<HTMLElement, 'clientHeight' | 'scrollHeight' | 'scrollTop'> }) => void;
}

// react-window normally scrolls its own outer div; here the box around the grid scrolls instead, and react-window
// gets the position of the box counted from its own first row.
function ListOuter({ children, onScroll }: ListOuterProps) {
  const rows = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = rows.current;
    const box = boxOf(el);
    if (!el || !box) return;
    const report = () =>
      onScroll({
        currentTarget: {
          clientHeight: box.clientHeight,
          scrollHeight: Math.max(el.scrollHeight, box.clientHeight),
          scrollTop: Math.max(0, -rowsTop(el, box)),
        },
      });
    box.addEventListener('scroll', report, { passive: true });
    return () => box.removeEventListener('scroll', report);
  }, [onScroll]);
  // Own stacking layer so focus outlines and positioned cells in rows stay below the sticky header.
  return (
    <div ref={rows} data-rows="" style={{ position: 'relative', zIndex: 0 }}>
      {children}
    </div>
  );
}

const listProps = {
  itemKey: (index: number, data: { rowId: string | number }[]) => String(data[index]?.rowId ?? index),
  outerElementType: ListOuter,
  overscanCount: 6,
} as object;

export interface VirtualRows {
  // For the DataGrid.
  grid: RefObject<HTMLDivElement | null>;
  // `outer` is the width of the box with its scrollbar and padding, `width` without. Both can be fractions (page zoom).
  size: { height: number; width: number; outer: number };
  show: (index: number) => void;
  listProps: object;
  onKeyDownCapture: (e: ReactKeyboardEvent<HTMLDivElement>) => void;
  onFocus: (e: FocusEvent<HTMLDivElement>) => void;
}

// Where a key takes the focus from a row or a cell; null for a key that is not ours. Index -1 is the header.
function moveOf(e: KeyboardEvent, count: number, page: number): { index: number; col: number } | null {
  if (!(e.target instanceof HTMLElement)) return null;
  const row = e.target.closest<HTMLElement>('[data-id][aria-rowindex]');
  // Arrow Down on a menu button opens its menu.
  if (!row || (e.key === 'ArrowDown' && e.target.matches('[aria-haspopup]'))) return null;
  const cell = e.target === row ? null : e.target.closest<HTMLElement>('[role="gridcell"]');
  const col = cell ? [...row.querySelectorAll('[role="gridcell"]')].indexOf(cell) : -1;
  const at = Number(row.getAttribute('aria-rowindex')) - 2;
  const edge = !cell || e.ctrlKey;
  const last = count - 1;
  const within = (index: number): number => Math.min(last, Math.max(0, index));
  switch (e.key) {
    case 'ArrowDown':
      return { index: within(at + 1), col };
    case 'ArrowUp':
      return { index: at - 1, col };
    case 'PageDown':
      return { index: within(at + page), col };
    case 'PageUp':
      return { index: within(at - page), col };
    case 'Home':
      return edge ? { index: 0, col } : null;
    case 'End':
      return edge ? { index: last, col } : null;
    default:
      return null;
  }
}

// `rowPx` must match the drawn row with its border. Rows need `data-id`; `count` 0 may mean the grid is not drawn.
export function useVirtualRows(count: number, rowPx: number): VirtualRows {
  const grid = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ height: 0, width: 0, outer: 0 });
  const empty = count === 0;
  const page = Math.max(1, Math.floor(size.height / rowPx) - 1);

  useLayoutEffect(() => {
    const box = boxOf(grid.current);
    if (!box) return;
    const ro = new ResizeObserver((entries) => {
      const height = Math.max(rowPx, box.clientHeight - (headOf(grid.current)?.offsetHeight ?? 0));
      const inner = entries.find((e) => e.target === box)?.contentRect.width;
      const outer = box.getBoundingClientRect().width;
      setSize((s) => {
        const width = inner ?? s.width;
        return s.height === height && s.width === width && s.outer === outer ? s : { height, width, outer };
      });
      // Firefox resets the scroll position of a hidden box without a scroll event, and content above a grid can grow:
      // report the position again so the list does not draw the wrong rows.
      if (box.clientHeight > 0) box.dispatchEvent(new Event('scroll'));
    });
    ro.observe(box);
    if (box.firstElementChild) ro.observe(box.firstElementChild);
    return () => ro.disconnect();
  }, [empty, rowPx]);

  // Fluent moves the focus between the drawn rows in a window listener, before React sees the key. Cancelled here, so
  // every move between rows goes through onKeyDown.
  useLayoutEffect(() => {
    const el = grid.current;
    const cancel = (e: Event): void => {
      const { relatedEvent } = (e as CustomEvent<{ relatedEvent?: Event }>).detail;
      if (relatedEvent instanceof KeyboardEvent && moveOf(relatedEvent, count, page)) e.preventDefault();
    };
    el?.addEventListener('tabster:movefocus', cancel);
    return () => el?.removeEventListener('tabster:movefocus', cancel);
  }, [count, page]);

  // The grid counts the body rows only; the header row counts too (`aria-rowindex` starts at 2).
  useLayoutEffect(() => {
    grid.current?.setAttribute('aria-rowcount', String(count + 1));
  }, [count]);

  const show = useCallback(
    (index: number): void => {
      const el = grid.current;
      const rows = el?.querySelector('[data-rows]');
      const box = boxOf(el);
      if (!rows || !box || box.clientHeight === 0) return;
      const top = rowsTop(rows, box) + index * rowPx;
      const last = box.clientHeight - (headOf(el)?.offsetHeight ?? 0) - rowPx;
      if (top >= 0 && top <= last) return;
      // The nearest edge for a row close by, the middle for one further than a page away.
      const far = top < -last || top > 2 * last;
      box.scrollTop += far ? top - last / 2 : top < 0 ? top : top - last;
    },
    [rowPx],
  );

  // For the capture phase: Fluent's own handler on the grid would move the focus a second time.
  const onKeyDownCapture = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    const move = moveOf(e.nativeEvent, count, page);
    if (!move) return;
    e.preventDefault();
    e.stopPropagation();
    const { index, col } = move;
    if (index < 0) {
      const heads = [...(grid.current?.querySelectorAll(HEAD) ?? [])];
      const button = (h: Element | undefined) => h?.querySelector<HTMLElement>('[role="button"]');
      (button(heads[col]) ?? button(heads[0]))?.focus();
      return;
    }
    show(index);
    // Drawn and focused before the next key: a row that leaves the page takes the focus and the next key with it.
    flushSync(() => boxOf(grid.current)?.dispatchEvent(new Event('scroll')));
    const next = grid.current?.querySelector<HTMLElement>(`[data-id][aria-rowindex="${index + 2}"]`);
    const into = col >= 0 ? next?.querySelectorAll<HTMLElement>('[role="gridcell"]')[col] : null;
    (into ?? next)?.focus();
  };

  // The browser counts a row under the sticky header as visible, so keyboard focus can land on a
  // covered row. scroll-padding-top is not used because Chromium then centres the focused row and
  // Page Down moves half a page. :active leaves mouse presses alone, so the row does not move under the pointer.
  const onFocus = (e: FocusEvent<HTMLDivElement>): void => {
    const box = boxOf(grid.current);
    const head = headOf(grid.current);
    const row = e.target.closest('[data-id][aria-rowindex]');
    if (!box || !head || !row || row.matches(':active')) return;
    const covered = head.getBoundingClientRect().bottom - row.getBoundingClientRect().top;
    if (covered > 0) box.scrollTop -= covered;
  };

  return { grid, size, show, listProps, onKeyDownCapture, onFocus };
}

// The same item can be in two grids of one box: a click on it in one must not scroll to the other.
function inOtherGrid(grid: HTMLElement | null, id: number): boolean {
  const box = boxOf(grid);
  if (!box) return false;
  const { top, bottom } = box.getBoundingClientRect();
  return [...box.querySelectorAll(`[data-id="${id}"][aria-rowindex]`)].some((row) => {
    const r = row.getBoundingClientRect();
    return !grid?.contains(row) && r.bottom > top && r.top < bottom;
  });
}

// The last selection brought into sight in each view. It outlives a box that is drawn again for another filter, and
// lets only the first of two grids that hold the item scroll to it.
const broughtIn = new WeakMap<Element, object>();

// Brings the selected item into sight when it is selected, not when a filter or the order changes the rows.
export function useShowSelected(
  selected: { id: number | null },
  rows: ReadonlyArray<{ item: { id: number } }>,
  { grid, show }: Pick<VirtualRows, 'grid' | 'show'>,
): void {
  const now = useRef(rows);
  useLayoutEffect(() => {
    now.current = rows;
  });
  // On `selected`, not its id: selecting the same item again scrolls to it again.
  useEffect(() => {
    if (selected.id === null || inOtherGrid(grid.current, selected.id)) return;
    const view = boxOf(grid.current)?.parentElement;
    const at = now.current.findIndex((r) => r.item.id === selected.id);
    if (at < 0 || !view || broughtIn.get(view) === selected) return;
    broughtIn.set(view, selected);
    show(at);
  }, [selected, grid, show]);
}
