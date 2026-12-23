import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';

const OVERSCAN_PX = 600;
const STEP_PX = 200;
// Used until the box has been measured.
const FIRST_HEIGHT_PX = 800;

export interface DrawnRow {
  index: number;
  gap: number;
}

export interface DrawnRows {
  rows: DrawnRow[];
  after: number;
}

export function rowOffsets(keys: readonly string[], heights: ReadonlyMap<string, number>, estimate: number): number[] {
  const out = [0];
  let at = 0;
  for (const key of keys) {
    at += heights.get(key) ?? estimate;
    out.push(at);
  }
  return out;
}

// Keep neighbouring and boundary tab stops mounted so Tab can reach them instead of leaving the list.
export function keptRows(
  count: number,
  isTabStop: (index: number) => boolean,
  focused: number,
  tabbable: number,
): Set<number> {
  const kept = new Set([tabbable, focused]);
  const search = (from: number, step: 1 | -1): void => {
    for (let i = from; i >= 0 && i < count; i += step)
      if (isTabStop(i)) {
        kept.add(i);
        return;
      }
  };
  search(0, 1);
  search(focused - 1, -1);
  search(focused + 1, 1);
  search(count - 1, -1);
  return kept;
}

// Leave space for omitted rows so mounting only nearby rows preserves the scroll range.
export function rowsToDraw(
  offsets: readonly number[],
  top: number,
  height: number,
  keep: ReadonlySet<number>,
): DrawnRows {
  const total = offsets[offsets.length - 1] ?? 0;
  const from = Math.max(0, Math.min(top, total - height) - OVERSCAN_PX);
  const to = top + height + OVERSCAN_PX;
  let end = 0;
  const rows: DrawnRow[] = [];
  for (let index = 0; index + 1 < offsets.length; index++) {
    const [start, stop] = [offsets[index] ?? 0, offsets[index + 1] ?? 0];
    if (!keep.has(index) && (stop <= from || start >= to)) continue;
    rows.push({ index, gap: start - end });
    end = stop;
  }
  return { rows, after: total - end };
}

export interface Box {
  top: number;
  bottom: number;
}

// Preserve the top row first, then give the pinned row priority if it would fall outside the view.
export function scrollToHold(view: Box, held: { row: Box; at: number } | null, pinned: Box | null): number {
  const by = held ? held.row.top - view.top - held.at : 0;
  if (!pinned) return by;
  const [top, bottom] = [pinned.top - by, pinned.bottom - by];
  if (top < view.top) return by + top - view.top;
  if (bottom > view.bottom) return by + Math.min(bottom - view.bottom, top - view.top);
  return by;
}

interface Memory {
  place: { key: string; at: number; scrollTop: number; keys: readonly string[] } | null;
  pinned: string | null;
}

const rowOf = (box: HTMLElement, attribute: string, key: string): HTMLElement | null =>
  box.querySelector<HTMLElement>(`[${attribute}="${CSS.escape(key)}"]`);

function notePlace(box: HTMLElement, attribute: string, keys: readonly string[], memory: Memory): void {
  const { top } = box.getBoundingClientRect();
  memory.place = null;
  for (const el of box.querySelectorAll<HTMLElement>(`[${attribute}]`)) {
    const r = el.getBoundingClientRect();
    if (r.bottom <= top) continue;
    memory.place = { key: el.getAttribute(attribute) ?? '', at: r.top - top, scrollTop: box.scrollTop, keys };
    return;
  }
}

// Do not restore an old position after the list changes or the user scrolls.
function holdPlace(box: HTMLElement, attribute: string, keys: readonly string[], memory: Memory): void {
  if (box.clientHeight === 0) return;
  const was = memory.place;
  if (was?.keys !== keys) memory.pinned = null;
  const held = was && was.keys === keys && was.scrollTop === box.scrollTop ? was : null;
  const row = held && rowOf(box, attribute, held.key);
  const pin = memory.pinned === null ? null : rowOf(box, attribute, memory.pinned);
  const by = scrollToHold(
    box.getBoundingClientRect(),
    held && row ? { row: row.getBoundingClientRect(), at: held.at } : null,
    pin?.getBoundingClientRect() ?? null,
  );
  if (Math.abs(by) >= 1) box.scrollBy(0, by);
  const at = row ? row.getBoundingClientRect().top - box.getBoundingClientRect().top : NaN;
  if (held && Math.abs(at - held.at) < 1) memory.place = { ...held, scrollTop: box.scrollTop };
  else notePlace(box, attribute, keys, memory);
}

export interface RowWindow extends DrawnRows {
  // Pinning on focus must not scroll; show also brings an unmounted row into view.
  show: (key: string) => void;
  pin: (key: string) => void;
}

export function useRowWindow(
  scroller: RefObject<HTMLElement | null>,
  attribute: string,
  keys: readonly string[],
  estimate: number,
  keep: ReadonlySet<number>,
): RowWindow {
  const [view, setView] = useState({ top: 0, height: FIRST_HEIGHT_PX });
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(() => new Map());
  const offsets = useMemo(() => rowOffsets(keys, heights, estimate), [keys, heights, estimate]);
  const drawn = useMemo(() => rowsToDraw(offsets, view.top, view.height, keep), [offsets, view, keep]);
  const memory = useRef<Memory>({ place: null, pinned: null });

  useLayoutEffect(() => {
    const box = scroller.current;
    if (!box) return;
    const known = memory.current;
    const read = (): void => {
      const top = Math.floor(box.scrollTop / STEP_PX) * STEP_PX;
      const height = box.clientHeight + STEP_PX;
      setView((v) => (v.top === top && v.height === height ? v : { top, height }));
    };
    const onScroll = (): void => {
      // Release offscreen pins even when scrolling had no preceding wheel, pointer or key event.
      const row = known.pinned === null ? null : rowOf(box, attribute, known.pinned)?.getBoundingClientRect();
      const { top, bottom } = box.getBoundingClientRect();
      if (row && (row.bottom <= top || row.top >= bottom)) known.pinned = null;
      notePlace(box, attribute, keys, known);
      read();
    };
    let width = box.clientWidth;
    const ro = new ResizeObserver(() => {
      if (box.clientWidth !== width) known.pinned = null;
      width = box.clientWidth;
      holdPlace(box, attribute, keys, known);
      read();
    });
    ro.observe(box);
    const release = (): void => {
      known.pinned = null;
    };
    const input = ['wheel', 'pointerdown', 'keydown'] as const;
    for (const type of input) box.addEventListener(type, release, { capture: true, passive: true });
    box.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      ro.disconnect();
      for (const type of input) box.removeEventListener(type, release, { capture: true });
      box.removeEventListener('scroll', onScroll);
    };
  }, [scroller, attribute, keys]);

  // Keep measured heights across width changes: they are better guesses than the fixed estimate.
  useLayoutEffect(() => {
    const box = scroller.current;
    if (!box) return;
    holdPlace(box, attribute, keys, memory.current);
    const rows = drawn.rows.flatMap(({ index }) => {
      const key = keys[index];
      const el = key === undefined ? null : rowOf(box, attribute, key);
      return key !== undefined && el ? [{ key, el }] : [];
    });
    const list = rows[0]?.el.parentElement;
    if (!list) return;
    const between = parseFloat(getComputedStyle(list).rowGap) || 0;
    const ro = new ResizeObserver(() => {
      const changed = rows
        .map(({ key, el }) => [key, el.getBoundingClientRect().height + between] as const)
        .filter(([key, now]) => now > between && Math.abs(now - (heights.get(key) ?? estimate)) >= 0.5);
      if (changed.length === 0) return;
      holdPlace(box, attribute, keys, memory.current);
      setHeights((h) => new Map([...h, ...changed]));
    });
    for (const { el } of rows) ro.observe(el);
    return () => ro.disconnect();
  }, [scroller, attribute, keys, estimate, heights, drawn]);

  const show = (key: string): void => {
    const box = scroller.current;
    if (!box) return;
    memory.current.pinned = key;
    const row = rowOf(box, attribute, key);
    if (row) return row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const index = keys.indexOf(key);
    const [from, to] = [offsets[index], offsets[index + 1]];
    if (from === undefined || to === undefined) return;
    if (from < box.scrollTop) box.scrollTo({ top: from });
    else if (to > box.scrollTop + box.clientHeight) box.scrollTo({ top: to - box.clientHeight });
  };
  const pin = (key: string): void => {
    memory.current.pinned = key;
  };
  return { ...drawn, show, pin };
}
