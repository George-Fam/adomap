import type { WorkItem } from '../../api/generated/WorkItem';
import { childrenIndex, isBlocked, isDone, isLate } from '../../domain/workspace';
import '../../styles/rollup.css';
import type { ContentView, ViewActions, ViewContext } from '../contract';
import { forecastHint } from '../../domain/pace/itemForecast';
import { h } from '../shared/dom';
import { canForecast, itemForecast } from '../shared/itemForecast';
import {
  columnLookup,
  descendantsOf,
  forecast,
  summarize,
  teamsForecast,
  teamsForecastText,
  type Summary,
} from './model';

interface CardInfo {
  desc: WorkItem[];
  work: WorkItem[];
  subtree: WorkItem[];
}

export function renderRollup(container: HTMLElement, ctx: ViewContext, actions: ViewActions): ContentView {
  const { model, profile, asOf } = ctx;
  const kids = childrenIndex(ctx.byId.values());
  const columnOf = columnLookup(model.columns);
  const unplannedIdx = model.columns.length - 1;
  const flat = model.groupLevel === model.cardLevel;

  const collapsedGroups = new Set<string>();
  const expandedCards = new Set<number>();
  const expandedFolds = new Set<string>();
  let hideDone = true;
  let visible: (id: number) => boolean = () => true;
  let selected: number | null = null;

  const infos = new Map<number, CardInfo>();
  const infoOf = (card: WorkItem): CardInfo => {
    let i = infos.get(card.id);
    if (!i) {
      const desc = descendantsOf(card.id, kids);
      i = { desc, work: desc.length > 0 ? desc : [card], subtree: [card, ...desc] };
      infos.set(card.id, i);
    }
    return i;
  };
  const summaryOf = (work: WorkItem[], subtree: WorkItem[]): Summary =>
    summarize(work, subtree, profile, asOf, columnOf, unplannedIdx);

  const root = h('div', { class: 'ru-root' });
  const bar = h('div', { class: 'ru-bar' });
  const count = h('span', { class: 'ru-count-all' });
  const hideBox = h('input', { type: 'checkbox', checked: true });
  hideBox.checked = true;
  hideBox.addEventListener('change', () => {
    hideDone = hideBox.checked;
    render();
  });
  bar.append(h('label', { class: 'ru-check' }, hideBox, 'Hide done'), count);
  const head = h(
    'div',
    { class: 'ru-row ru-head', role: 'presentation' },
    h('div', {}, 'Item'),
    h('div', {}, 'Progress'),
    h('div', {}, 'Done'),
    h('div', {}, 'Flags'),
    h('div', {}, 'Sprints'),
  );
  const list = h('div', { class: 'ru-list' });
  root.append(bar, head, list);
  container.replaceChildren(root);

  const chip = (it: WorkItem): HTMLElement =>
    h(
      'span',
      { class: `chip ru-state s-${it.state_category}${isBlocked(it, profile) ? ' is-blocked' : ''}` },
      it.state,
    );

  const badge = (text: string, kind: string, title: string): HTMLElement =>
    h('span', { class: `chip ru-badge ru-${kind}`, title }, text);

  const progress = (s: Summary): HTMLElement => {
    const t = s.tally;
    const wrap = h('div', { class: 'ru-prog' });
    if (t.count === 0) return wrap;
    const pct = (n: number): string => `${(n / t.count) * 100}%`;
    wrap.style.setProperty('--done', pct(t.done));
    wrap.style.setProperty('--wip', pct(t.inProgress));
    wrap.setAttribute('role', 'img');
    wrap.setAttribute('aria-label', `${t.done} of ${t.count} done, ${t.inProgress} in progress`);
    wrap.append(h('span', { class: 'ru-fill-done' }), h('span', { class: 'ru-fill-wip' }));
    return wrap;
  };

  const counts = (s: Summary): HTMLElement => {
    const t = s.tally;
    const el = h('div', { class: 'ru-counts' });
    if (t.count === 0) return el;
    el.append(h('span', {}, `${t.done}/${t.count}`));
    if (t.points > 0) el.append(h('span', { class: 'ru-pts' }, `${t.donePoints}/${t.points} pts`));
    return el;
  };

  const flags = (s: Summary, self: WorkItem | null): HTMLElement => {
    const el = h('div', { class: 'ru-flags' });
    if (s.blocked > 0) el.append(badge(`${s.blocked} blocked`, 'blocked', 'Blocked items in this subtree'));
    if (s.deps > 0) el.append(badge(`${s.deps} ext dep`, 'dep', 'Open external dependencies in this subtree'));
    if (s.late > 0) {
      const own = self !== null && isLate(self, asOf);
      el.append(badge(own ? 'late' : `${s.late} late`, 'late', 'Target date passed and not done'));
    }
    return el;
  };

  /**
   * A group's forecast hint (`≈ Sprint 14 (50%)`), on demand: a button per group row, never history for
   * every group on load. The history request is the same for every item and shared (panel, Pace), so
   * the first click loads it and the next ones only compute.
   */
  const hints = new Map<number, { text: string; title: string } | 'loading'>();
  const fillHint = (el: HTMLElement, it: WorkItem): void => {
    const state = hints.get(it.id);
    if (state === undefined) {
      const b = h('button', { type: 'button', class: 'ru-hint-btn' }, 'Forecast');
      b.title = 'When will this be done? Loads the backlog history, once for all rows.';
      b.setAttribute('aria-label', `Forecast ${it.title}`);
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        hints.set(it.id, 'loading');
        refreshHints(it);
        void itemForecast(ctx, actions, it).then((r) => {
          hints.set(it.id, 'note' in r ? { text: 'no forecast', title: r.note } : forecastHint(r));
          refreshHints(it);
        });
      });
      b.addEventListener('keydown', (e) => e.stopPropagation());
      el.replaceChildren(b);
    } else if (state === 'loading') {
      el.replaceChildren('Forecasting…');
    } else {
      el.title = state.title;
      el.replaceChildren(state.text);
    }
  };
  const refreshHints = (it: WorkItem): void => {
    for (const el of list.querySelectorAll<HTMLElement>(`[data-id="${it.id}"] .ru-hint`)) fillHint(el, it);
  };

  const span = (s: Summary, forecastOf: WorkItem | null = null): HTMLElement => {
    const el = h('div', { class: 'ru-span' });
    if (s.first !== null && s.last !== null) {
      const a = model.columns[s.first]?.name ?? '';
      const b = model.columns[s.last]?.name ?? '';
      el.append(a === b ? a : `${a} → ${b}`);
    }
    if (s.unplanned) el.append(badge('unplanned', 'unplanned', 'Open work with no sprint'));
    if (forecastOf && canForecast(ctx, forecastOf)) {
      const hint = h('span', { class: 'ru-hint', 'aria-live': 'polite' });
      fillHint(hint, forecastOf);
      el.append(hint);
    }
    return el;
  };

  interface RowOpts {
    depth: number;
    kind: 'group' | 'card' | 'leaf';
    item: WorkItem | null;
    title: string;
    summary: Summary | null;
    /** Undefined: no chevron. */
    expanded?: boolean;
    onToggle?: () => void;
    dim?: boolean;
    note?: string;
    /**
     * A group's header: a click anywhere on the row (but on the title, which opens the item) and
     * Enter or Space on the focused row fold or unfold it. `key` names the row to focus again.
     */
    rowToggles?: string;
  }

  const row = (o: RowOpts): HTMLElement => {
    const el = h('div', { class: `ru-row ru-${o.kind}${o.dim ? ' ru-dim' : ''}` });
    el.style.setProperty('--depth', String(o.depth));
    if (o.item) {
      el.dataset.id = String(o.item.id);
      if (o.item.id === selected) el.classList.add('ru-selected');
    }
    const name = h('div', { class: 'ru-name' });
    const label = o.item ? `${o.item.title} #${o.item.id}` : o.title;
    if (o.expanded !== undefined && o.onToggle && o.rowToggles !== undefined) {
      // The row is the control: one tab stop, its state on the row. The arrow only shows it.
      const onToggle = o.onToggle;
      el.classList.add('ru-toggles');
      el.tabIndex = 0;
      el.dataset.toggle = o.rowToggles;
      el.setAttribute('aria-expanded', String(o.expanded));
      el.setAttribute('aria-label', `${o.expanded ? 'Collapse' : 'Expand'} ${label}`);
      el.addEventListener('click', onToggle);
      el.addEventListener('keydown', (e) => {
        if (e.target !== el || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        onToggle();
      });
      name.append(h('span', { class: 'ru-chev', 'aria-hidden': 'true' }, o.expanded ? '▾' : '▸'));
    } else if (o.expanded !== undefined && o.onToggle) {
      const toggle = h('button', {
        type: 'button',
        class: 'ru-chev',
        'aria-expanded': String(o.expanded),
        'aria-label': `${o.expanded ? 'Collapse' : 'Expand'} ${o.title}`,
      });
      toggle.textContent = o.expanded ? '▾' : '▸';
      toggle.addEventListener('click', o.onToggle);
      name.append(toggle);
    } else {
      name.append(h('span', { class: 'ru-chev-gap' }));
    }
    if (o.item) {
      const it = o.item;
      const t = h('button', { type: 'button', class: 'ru-title', title: it.title }, it.title);
      t.addEventListener('click', (e) => {
        // On a group's row the title opens the item; the rest of the row folds it.
        e.stopPropagation();
        actions.select(it.id);
      });
      t.addEventListener('keydown', (e) => e.stopPropagation());
      name.append(t, h('span', { class: 'ru-id' }, `#${it.id}`), chip(it));
    } else {
      name.append(h('span', { class: 'ru-title-plain' }, o.title));
    }
    if (o.note) name.append(h('span', { class: 'ru-note' }, o.note));
    el.append(name);
    if (o.summary) {
      el.append(
        progress(o.summary),
        counts(o.summary),
        flags(o.summary, o.item),
        span(o.summary, o.kind === 'group' ? o.item : null),
      );
    }
    return el;
  };

  const foldRow = (key: string, depth: number, label: string, items: () => HTMLElement[]): HTMLElement[] => {
    const open = expandedFolds.has(key);
    const r = row({
      depth,
      kind: 'leaf',
      item: null,
      title: label,
      summary: null,
      expanded: open,
      onToggle: () => {
        if (open) expandedFolds.delete(key);
        else expandedFolds.add(key);
        render();
      },
    });
    r.classList.add('ru-fold');
    return open ? [r, ...items()] : [r];
  };

  const leafRow = (it: WorkItem, depth: number): HTMLElement => {
    const s = summaryOf([it], [it]);
    const r = row({ depth, kind: 'leaf', item: it, title: it.title, summary: null });
    const pts = it.points !== null ? `${it.points} pts` : '';
    r.append(
      h('div', {}),
      h('div', { class: 'ru-counts' }, pts),
      flags(s, it),
      h('div', { class: 'ru-span' }, sprintName(it)),
    );
    return r;
  };
  const sprintName = (it: WorkItem): string => {
    const c = columnOf(it.iteration);
    return c === unplannedIdx ? 'unplanned' : (model.columns[c]?.name ?? '');
  };

  const cardRows = (card: WorkItem, depth: number): HTMLElement[] => {
    const info = infoOf(card);
    const open = expandedCards.has(card.id);
    const expandable = info.desc.length > 0;
    const out = [
      row({
        depth,
        kind: 'card',
        item: card,
        title: card.title,
        summary: summaryOf(info.work, info.subtree),
        expanded: expandable ? open : undefined,
        onToggle: () => {
          if (open) expandedCards.delete(card.id);
          else expandedCards.add(card.id);
          render();
        },
      }),
    ];
    if (expandable && open) {
      const openKids = info.desc.filter((d) => !isDone(d));
      for (const d of openKids) out.push(leafRow(d, depth + 1));
      const done = info.desc.length - openKids.length;
      if (done > 0) {
        const line = h('div', { class: 'ru-row ru-doneline' }, h('div', { class: 'ru-name' }, `${done} done`));
        line.style.setProperty('--depth', String(depth + 1));
        out.push(line);
      }
    }
    return out;
  };

  const cardsWithFold = (cards: WorkItem[], depth: number, key: string): HTMLElement[] => {
    const isFullyDone = (c: WorkItem): boolean => isDone(c) && infoOf(c).work.every(isDone);
    const doneCards = hideDone ? cards.filter(isFullyDone) : [];
    const shown = hideDone ? cards.filter((c) => !isFullyDone(c)) : cards;
    const out = shown.flatMap((c) => cardRows(c, depth));
    if (doneCards.length > 0) {
      out.push(
        ...foldRow(`${key}:done`, depth, `${doneCards.length} done card${doneCards.length === 1 ? '' : 's'}`, () =>
          doneCards.flatMap((c) => cardRows(c, depth + 1)),
        ),
      );
    }
    return out;
  };

  const forecastText = (work: WorkItem[]): string | null => {
    // The whole project with its teams: each team at its own pace, on its own sprints.
    if (ctx.forecastTeams) {
      const t = teamsForecast(work, ctx.forecastTeams, asOf);
      return t && teamsForecastText(t, asOf);
    }
    const f = forecast(work, model.columns, asOf);
    if (!f) return null;
    const avg = Math.round(f.perSprint * 10) / 10;
    return `≈ ${f.sprints} sprint${f.sprints === 1 ? '' : 's'} left (${f.remaining} ${f.unit} remaining, avg ${avg} ${f.unit}/sprint)`;
  };

  const forecastLine = (work: WorkItem[], depth: number): HTMLElement | null => {
    const text = forecastText(work);
    if (!text) return null;
    const el = h('div', { class: 'ru-row ru-forecast' }, h('div', { class: 'ru-name' }, text));
    el.style.setProperty('--depth', String(depth));
    return el;
  };

  function render(): void {
    const scroll = list.scrollTop;
    const out: HTMLElement[] = [];
    let shownCards = 0;
    let allCards = 0;
    for (const g of model.groups) {
      const all = g.cells.flat();
      const cards = all.filter((c) => visible(c.id));
      allCards += all.length;
      shownCards += cards.length;
      if (flat) {
        out.push(...cardsWithFold(cards, 0, 'flat'));
        continue;
      }
      const key = g.item ? `g${g.item.id}` : 'g-null';
      const open = !collapsedGroups.has(key);
      const works = cards.flatMap((c) => infoOf(c).work);
      const subtree = cards.flatMap((c) => infoOf(c).subtree);
      const own = g.item ? descendantsOf(g.item.id, kids) : [];
      const fallback = cards.length === 0 && all.length === 0 ? (own.length > 0 ? own : g.item ? [g.item] : []) : [];
      const summary = summaryOf(cards.length > 0 ? works : fallback, cards.length > 0 ? subtree : fallback);
      const empty = cards.length === 0;
      out.push(
        row({
          depth: 0,
          kind: 'group',
          item: g.item,
          title: 'Ungrouped',
          summary,
          expanded: open,
          dim: empty,
          note: empty ? (all.length === 0 ? '(no cards)' : '(no matching cards)') : undefined,
          rowToggles: key,
          onToggle: () => {
            // `open` is "not in collapsedGroups": folding adds the key, unfolding removes it.
            if (open) collapsedGroups.add(key);
            else collapsedGroups.delete(key);
            render();
            list.querySelector<HTMLElement>(`[data-toggle="${key}"]`)?.focus({ preventScroll: true });
          },
        }),
      );
      if (open && !empty) {
        const f = forecastLine(works, 1);
        if (f) out.push(f);
        out.push(...cardsWithFold(cards, 1, key));
      }
    }
    if (out.length === 0) out.push(h('p', { class: 'ru-empty' }, 'No items to show.'));
    count.textContent = `${shownCards} of ${allCards} cards`;
    list.replaceChildren(...out);
    list.scrollTop = scroll;
  }

  const mark = (id: number | null, on: boolean): HTMLElement | null => {
    if (id === null) return null;
    const el = list.querySelector<HTMLElement>(`[data-id="${id}"]`);
    el?.classList.toggle('ru-selected', on);
    return el;
  };

  render();

  return {
    setFilter(v) {
      visible = v;
      render();
    },
    setSelected(id) {
      mark(selected, false);
      selected = id;
      mark(id, true)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    },
    destroy() {
      list.replaceChildren();
    },
  };
}
