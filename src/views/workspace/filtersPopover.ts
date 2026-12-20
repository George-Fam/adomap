import { button, h, uid } from '../shared/dom';

export interface FiltersPopover {
  /** The button and the popover, to place in the toolbar. */
  el: HTMLElement;
  /** `count` filters set (the badge); `query`: search text too, which Clear filters also clears. */
  setCount(count: number, query: boolean): void;
}

/**
 * The toolbar's level selects and filters (#138). Wide, they sit inline in the toolbar and the
 * button is hidden: the stylesheet lays the parts out (`display: contents`). In a narrow toolbar
 * (a container query) they move into a popover under a "Filters" button, with a count badge and
 * "Clear filters". The popover closes on Escape, on an outside click and when the focus leaves
 * it; opening moves the focus into it, Escape returns it to the button.
 */
export function filtersPopover(controls: HTMLElement[], onClear: () => void): FiltersPopover {
  const badge = h('span', { class: 'chip ws-fbadge', 'aria-hidden': 'true', hidden: true });
  const pop = h('div', { class: 'ws-fpop', id: uid('ws-fpop'), role: 'group', 'aria-label': 'Filters' });
  const toggle = h(
    'button',
    { type: 'button', class: 'ws-fbtn', 'aria-expanded': 'false', 'aria-controls': pop.id },
    'Filters',
    badge,
  );
  const clear = button('Clear filters', () => {
    onClear();
    toggle.focus();
    close();
  });
  clear.classList.add('ws-fclear');
  pop.append(...controls, clear);
  const el = h('div', { class: 'ws-fbox' }, toggle, pop);

  const isOpen = (): boolean => el.classList.contains('is-open');

  function open(): void {
    el.classList.add('is-open');
    toggle.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', onOutside, true);
    const first = [...pop.querySelectorAll<HTMLElement>('select, input, button')].find(
      (c) => !(c as HTMLInputElement).disabled && c.getClientRects().length > 0,
    );
    first?.focus();
  }

  function close(): void {
    el.classList.remove('is-open');
    toggle.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onOutside, true);
  }

  function onOutside(e: Event): void {
    if (!el.contains(e.target as Node)) close();
  }

  toggle.addEventListener('click', () => (isOpen() ? close() : open()));
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !isOpen()) return;
    // Only the popover closes: not the detail panel too.
    e.stopPropagation();
    close();
    toggle.focus();
  });
  el.addEventListener('focusout', (e) => {
    const to = e.relatedTarget as Node | null;
    if (isOpen() && to && !el.contains(to)) close();
  });

  return {
    el,
    setCount(count, query) {
      badge.textContent = String(count);
      badge.hidden = count === 0;
      toggle.setAttribute('aria-label', count === 0 ? 'Filters' : `Filters, ${count} set`);
      clear.disabled = count === 0 && !query;
    },
  };
}
