import { useRef, type RefObject } from 'react';
import { isDrawn, useBoardKeys } from '../shared/boardKeys';

const HEAD = '.rm-groupin';
const ROW = `${HEAD}, .rm-card, .ln-card`;
const LABEL = '.rm-label, .ln-labelcell';
const BAR = '.rm-bar, .ln-bar, .rm-hatch';

const rowOf = (el: HTMLElement): HTMLElement => el.closest<HTMLElement>(ROW) ?? el;
const buttons = (el: HTMLElement): HTMLElement[] => [...el.querySelectorAll<HTMLElement>('button')];

// Both Roadmap boards: a list of rows, where a row is a group heading or a card with its title and its bar.
export function useRowKeys(scroller: RefObject<HTMLElement | null>, selected: number | null) {
  // Up and Down stay on the titles or on the bars, also past a group heading.
  const onBars = useRef(true);
  const main = (el: HTMLElement): HTMLElement => {
    const row = rowOf(el);
    return (onBars.current ? row.querySelector<HTMLElement>(BAR) : null) ?? buttons(row)[0] ?? el;
  };
  return useBoardKeys({
    root: scroller,
    scroller,
    selected,
    items: buttons,
    main,
    next: (from, key) => {
      const row = rowOf(from);
      if (key === 'ArrowLeft' || key === 'ArrowRight') {
        const all = buttons(row).filter(isDrawn);
        return all[all.indexOf(from) + (key === 'ArrowLeft' ? -1 : 1)] ?? null;
      }
      if (!row.matches(HEAD)) onBars.current = from.closest(LABEL) === null;
      const rows = [...(scroller.current?.querySelectorAll<HTMLElement>(ROW) ?? [])].filter(isDrawn);
      const at = rows.indexOf(row);
      const to =
        key === 'Home' ? rows[0] : key === 'End' ? rows[rows.length - 1] : rows[at + (key === 'ArrowUp' ? -1 : 1)];
      return to ? main(to) : null;
    },
    area: (el) => {
      const row = rowOf(el);
      const { top, bottom } = row.getBoundingClientRect();
      const { left, right } = el.getBoundingClientRect();
      const pinned = scroller.current ? parseFloat(getComputedStyle(scroller.current).scrollPaddingTop) || 0 : 0;
      const label = el.closest(LABEL) ? null : row.querySelector<HTMLElement>(LABEL);
      return {
        rect: { top, bottom, left, right },
        // The padding counts a pinned group heading, which does not cover itself.
        top: row.matches(HEAD) ? pinned - row.offsetHeight : pinned,
        left: label ? label.offsetWidth : null,
      };
    },
  });
}
