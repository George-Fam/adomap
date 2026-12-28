import { useLayoutEffect, useRef, type FocusEvent, type KeyboardEvent, type RefObject } from 'react';

const MOVES = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']);
export const isMoveKey = (key: string): boolean => MOVES.has(key);

export const KEYS_HINT = 'Arrow keys move between cards.';

export const isDrawn = (el: HTMLElement): boolean => el.isConnected && el.offsetParent !== null;

export interface BoardArea {
  rect: { top: number; bottom: number; left: number; right: number };
  // Widths covered by pinned headings and labels.
  top: number;
  // Null when the element is pinned sideways, so there is nothing to scroll to.
  left: number | null;
}

export interface BoardKeys {
  // Gets the focus when no item is left; it holds every item.
  root: RefObject<HTMLElement | null>;
  scroller: RefObject<HTMLElement | null>;
  selected: number | null;
  items: (root: HTMLElement) => HTMLElement[];
  main: (item: HTMLElement) => HTMLElement;
  next: (from: HTMLElement, key: string, ctrl: boolean) => HTMLElement | null;
  area: (item: HTMLElement) => BoardArea;
  // Whether a neighbour may take over from an item that is gone.
  replaces?: (gone: HTMLElement, by: HTMLElement) => boolean;
}

const idOf = (el: HTMLElement): string | undefined => el.closest<HTMLElement>('[data-id]')?.dataset['id'];

function by(from: number, to: number, start: number, end: number): number {
  if (from < start && to < end) return Math.max(from - start, to - end);
  if (to > end && from > start) return Math.min(from - start, to - end);
  return 0;
}

// One Tab stop for a board of buttons. The attribute is set on the elements, not through React: a move would
// otherwise draw every card again.
export function useBoardKeys(board: BoardKeys) {
  const { root, scroller, selected, items, main, next, area, replaces } = board;
  const last = useRef<HTMLElement | null>(null);
  const stop = useRef<HTMLElement | null>(null);
  const order = useRef<HTMLElement[]>([]);
  const inside = useRef(false);

  const reveal = (el: HTMLElement): void => {
    const box = scroller.current;
    if (!box) return;
    const { rect, top, left } = area(el);
    const view = box.getBoundingClientRect();
    const across = left === null ? 0 : by(rect.left, rect.right, view.left + left, view.left + box.clientWidth);
    box.scrollBy(across, by(rect.top, rect.bottom, view.top + top, view.top + box.clientHeight));
  };

  const stopFor = (all: HTMLElement[]): HTMLElement | null => {
    const el = last.current;
    if (el) {
      if (isDrawn(el)) return el;
      const id = idOf(el);
      const again = id === undefined ? undefined : all.find((x) => idOf(x) === id && isDrawn(x));
      if (again) return main(again);
      // Backwards first: the card before it, or the heading of the group that was closed.
      const at = order.current.indexOf(el);
      const near = [...order.current.slice(0, Math.max(0, at)).reverse(), ...order.current.slice(at + 1)].find(
        (x) => isDrawn(x) && (replaces?.(el, x) ?? true),
      );
      if (near) return main(near);
    }
    const first =
      (selected === null ? undefined : all.find((x) => idOf(x) === String(selected) && isDrawn(x))) ??
      all.find((x) => idOf(x) !== undefined && isDrawn(x)) ??
      all.find(isDrawn);
    return first ? main(first) : null;
  };

  // No dependency list: any render can draw, hide or remove cards.
  useLayoutEffect(() => {
    const box = root.current;
    if (!box) return;
    const all = items(box);
    const to = stopFor(all);
    // A card that is gone keeps its old neighbours until the focus moves on.
    if (!last.current || all.includes(last.current)) order.current = all;
    stop.current = to;
    for (const el of all) {
      const tab = el === to ? '0' : '-1';
      if (el.getAttribute('tabindex') !== tab) el.setAttribute('tabindex', tab);
    }
    if (!inside.current) return;
    const at = document.activeElement;
    if (at && at !== document.body) {
      inside.current = box.contains(at);
      if (!inside.current || at === box || isDrawn(at as HTMLElement)) return;
    }
    (to ?? box).focus({ preventScroll: true });
  });

  return {
    onKeyDown: (e: KeyboardEvent<HTMLElement>): void => {
      if (!isMoveKey(e.key) || e.defaultPrevented || e.altKey || e.metaKey || e.shiftKey) return;
      if (e.ctrlKey && e.key !== 'Home' && e.key !== 'End') return;
      const box = root.current;
      const from = box && items(box).find((el) => el === e.target);
      if (!from) return;
      e.preventDefault();
      next(from, e.key, e.ctrlKey)?.focus({ preventScroll: true });
    },
    onFocus: (e: FocusEvent<HTMLElement>): void => {
      inside.current = true;
      const box = root.current;
      const all = box ? items(box) : [];
      const el = all.find((x) => x === e.target);
      if (!el) return;
      last.current = el;
      order.current = all;
      if (stop.current !== el) stop.current?.setAttribute('tabindex', '-1');
      stop.current = el;
      el.setAttribute('tabindex', '0');
      // Not for the mouse: the card would move under the pointer.
      if (el.matches(':focus-visible')) reveal(el);
    },
    onBlur: (e: FocusEvent<HTMLElement>): void => {
      // Not a choice to leave: the window lost the focus (the element stays active), or the element was just hidden.
      // Chromium reports the second as soon as something measures the page, so before the effect above.
      if (document.activeElement === e.target || (!e.relatedTarget && !isDrawn(e.target))) return;
      inside.current = e.currentTarget.contains(e.relatedTarget);
    },
  };
}
