import { VIEW_GROUPS, type ViewMode } from '../../domain/workspace';
import { h, uid } from '../shared/dom';

export interface ViewTabs {
  /** The tab list, its groups under their muted captions. */
  el: HTMLElement;
  /** Marks `view` as the selected tab; the panel is labelled by it. */
  select(view: ViewMode): void;
  /** Moves the keyboard focus to the selected tab. */
  focus(): void;
}

/**
 * The view switcher (#136): one ARIA tab list, its tabs grouped by purpose (Progress, Plan, Act,
 * Items) under muted captions. Manual activation: the arrow keys, Home and End move the focus,
 * Enter or Space (a click) opens the view, since a view may take a while to draw. Only the
 * selected tab is in the Tab order. `panel` is the element the tabs control.
 */
export function viewTabs(panel: HTMLElement, onPick: (view: ViewMode) => void): ViewTabs {
  panel.id ||= uid('ws-panel');
  panel.setAttribute('role', 'tabpanel');
  const tabs: Array<[ViewMode, HTMLButtonElement]> = [];
  const groups = VIEW_GROUPS.map((g) => {
    const caption = h('span', { class: 'ws-tabcap', id: uid('ws-cap'), 'aria-hidden': 'true' }, g.caption);
    const seg = h('span', { class: 'ws-seg' });
    for (const [view, label] of g.views) {
      const b = h('button', {
        type: 'button',
        role: 'tab',
        id: uid('ws-tab'),
        'aria-controls': panel.id,
        'aria-describedby': caption.id,
        'data-view': view,
      });
      b.textContent = label;
      b.addEventListener('click', () => onPick(view));
      seg.append(b);
      tabs.push([view, b]);
    }
    return h('div', { class: 'ws-tabgroup', 'data-group': g.id }, caption, seg);
  });
  const el = h('div', { class: 'ws-tabs', role: 'tablist', 'aria-label': 'Views' }, ...groups);

  el.addEventListener('keydown', (e) => {
    const i = tabs.findIndex(([, b]) => b === document.activeElement);
    if (i < 0) return;
    const n = tabs.length;
    const to =
      e.key === 'ArrowRight'
        ? (i + 1) % n
        : e.key === 'ArrowLeft'
          ? (i - 1 + n) % n
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? n - 1
              : -1;
    if (to < 0) return;
    e.preventDefault();
    const b = tabs[to]?.[1];
    b?.focus();
    b?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });

  let current: HTMLButtonElement | null = null;
  return {
    el,
    select(view) {
      for (const [v, b] of tabs) {
        const on = v === view;
        b.setAttribute('aria-selected', String(on));
        b.tabIndex = on ? 0 : -1;
        if (on) current = b;
      }
      if (current) {
        panel.setAttribute('aria-labelledby', current.id);
        // At narrow widths the tab list scrolls: keep the selected tab in sight.
        current.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      }
    },
    focus() {
      current?.focus();
    },
  };
}
