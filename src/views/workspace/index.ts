import type { AppError } from '../../api/generated/AppError';
import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { buildMap, visibleLevels } from '../../domain/mapModel';
import {
  asOfDate,
  cardRows,
  VIEWS,
  isReady,
  links,
  matchesFilters,
  noFilters,
  priorities,
  tally,
  type Filters,
  type StatusFilter,
  type ViewMode,
} from '../../domain/workspace';
import { levelOptions, loadLevelPrefs, loadViewPrefs, saveLevelPrefs, saveViewPrefs } from '../../state/mapPrefs';
import '../../styles/workspace.css';
import type { ContentView, ViewActions, ViewContext } from '../contract';
import { renderAttention } from '../attention';
import { renderBlockers } from '../blockers';
import { renderMap } from '../map';
import { renderPanel } from '../panel';
import { button, h } from '../shared/dom';
import { renderRoadmap } from '../roadmap';
import { renderRollup } from '../rollup';
import { renderSprint } from '../sprint';
import { renderTable } from '../table';
import { renderWaves } from '../waves';

/**
 * The area under the header: toolbar (levels, filters, rows menu, view tabs, totals),
 * the content view and the detail panel. Survives data refreshes: filters, selection and
 * scroll position stay.
 */
export interface Workspace {
  /** New data or profile: rebuild the model and the views, keep filters and selection. */
  update(snapshot: Snapshot, profile: Profile, fetchedAt: number | null): void;
}

/** What the workspace asks of the host's store. */
export interface WorkspaceHost {
  openItem(id: number): unknown;
  /** History snapshots, or the failure; never rejects. */
  history(request: HistoryRequest): Promise<HistoryResult | AppError>;
}

export function mountWorkspace(container: HTMLElement, store: WorkspaceHost): Workspace {
  const prefs = loadViewPrefs();
  let view: ViewMode = prefs.view;
  const collapsed = new Set<number | null>(prefs.collapsed);
  let filters: Filters = { ...noFilters };
  let selected: number | null = null;
  let data: { snapshot: Snapshot; profile: Profile; fetchedAt: number | null } | null = null;
  let ctx: ViewContext | null = null;
  let content: ContentView | null = null;

  // Toolbar controls
  const rowsSel = h('select', { 'aria-label': 'Row level' });
  const cardsSel = h('select', { 'aria-label': 'Card level' });
  const search = h('input', { type: 'search', placeholder: 'Search title or #id', 'aria-label': 'Search cards' });
  const status = h(
    'select',
    { 'aria-label': 'Status' },
    h('option', { value: 'all' }, 'Status: all'),
    h('option', { value: 'open' }, 'Open'),
    h('option', { value: 'done' }, 'Done'),
  );
  const ready = h('input', { type: 'checkbox' });
  const readyLabel = h(
    'label',
    { class: 'ws-check', title: 'Ready to start: open, with no open predecessor' },
    ready,
    'Ready only',
  );
  const prio = h('select', { 'aria-label': 'Priority' });
  const rowsMenu = h('details', { class: 'ws-menu' });
  const rowsSummary = h('summary', {}, 'Rows');
  const rowsList = h('div', { class: 'ws-menu-body' });
  rowsMenu.append(rowsSummary, rowsList);
  const tabs = VIEWS.map(([v, label]) => [v, button(label, () => setView(v))] as const);
  const totals = h('div', { class: 'ws-totals' });

  const toolbar = h(
    'div',
    { class: 'ws-toolbar' },
    // First, so the view switcher keeps its place whatever controls a view adds after it.
    h('span', { class: 'ws-seg', role: 'group', 'aria-label': 'View' }, ...tabs.map(([, b]) => b)),
    h('label', { class: 'ws-field' }, 'Rows', rowsSel),
    h('label', { class: 'ws-field' }, 'Cards', cardsSel),
    search,
    status,
    readyLabel,
    prio,
    rowsMenu,
    totals,
  );
  const main = h('div', { class: 'ws-content' });
  const panel = h('aside', { class: 'ws-panel', 'aria-label': 'Work item details', hidden: true });
  container.replaceChildren(h('div', { class: 'ws' }, toolbar, h('div', { class: 'ws-body' }, main, panel)));

  const actions: ViewActions = {
    select: (id) => select(id),
    openItem: (id) => void store.openItem(id),
    loadHistory: (request) => store.history(request),
    setCardLevel: (level) => {
      if (ctx && level >= ctx.model.groupLevel) setLevels(ctx.model.groupLevel, level);
    },
    toggleGroup: (key) => {
      if (collapsed.has(key)) collapsed.delete(key);
      else collapsed.add(key);
      persist();
      renderContent();
      renderRowsMenu();
    },
  };

  function persist(): void {
    saveViewPrefs({ view, collapsed: [...collapsed] });
  }

  function select(id: number | null): void {
    selected = id !== null && ctx?.byId.has(id) ? id : null;
    content?.setSelected(selected);
    if (ctx) renderPanel(panel, ctx, selected, actions);
    else panel.hidden = true;
  }

  function setView(v: ViewMode): void {
    if (v === view) return;
    view = v;
    persist();
    renderContent();
  }

  function visible(): (id: number) => boolean {
    const c = ctx;
    if (!c) return () => true;
    return (id) => {
      const it = c.byId.get(id);
      return it ? matchesFilters(it, filters, c.ready.has(id)) : false;
    };
  }

  function renderContent(): void {
    content?.destroy();
    content = null;
    main.replaceChildren();
    for (const [v, b] of tabs) b.setAttribute('aria-pressed', String(view === v));
    rowsMenu.hidden = view !== 'map';
    const c = ctx;
    if (!c) return;
    const host = h('div', { class: 'ws-view' });
    main.append(host);
    const renderers: Record<ViewMode, () => ContentView> = {
      rollup: () => renderRollup(host, c, actions),
      roadmap: () => renderRoadmap(host, c, actions),
      waves: () => renderWaves(host, c, actions),
      map: () => renderMap(host, c, { collapsed }, actions),
      table: () => renderTable(host, c, actions),
      blockers: () => renderBlockers(host, c, actions),
      attention: () => renderAttention(host, c, actions),
      sprint: () => renderSprint(host, c, actions),
    };
    const cv = renderers[view]();
    cv.setFilter(visible());
    cv.setSelected(selected);
    content = cv;
  }

  function applyFilters(): void {
    content?.setFilter(visible());
  }

  function fillLevels(profile: Profile, groupLevel: number, cardLevel: number): void {
    const vis = visibleLevels(profile);
    const opts = (sel: HTMLSelectElement, ids: number[], value: number): void => {
      sel.replaceChildren(
        ...ids.map((i) => {
          const o = h('option', { value: String(i) }, profile.levels[i]?.name ?? `Level ${i + 1}`);
          o.selected = i === value;
          return o;
        }),
      );
      sel.disabled = ids.length < 2;
    };
    opts(rowsSel, vis, groupLevel);
    opts(
      cardsSel,
      vis.filter((i) => i >= groupLevel),
      cardLevel,
    );
  }

  function setLevels(group: number, card: number): void {
    if (!data) return;
    const { profile } = data;
    saveLevelPrefs({ group: profile.levels[group]?.name, card: profile.levels[card]?.name });
    rebuild();
  }
  rowsSel.addEventListener('change', () => {
    if (!ctx) return;
    const g = Number(rowsSel.value);
    const vis = data ? visibleLevels(data.profile) : [];
    const c = ctx.model.cardLevel >= g ? ctx.model.cardLevel : (vis.find((i) => i > g) ?? g);
    setLevels(g, c);
  });
  cardsSel.addEventListener('change', () => {
    if (ctx) setLevels(ctx.model.groupLevel, Number(cardsSel.value));
  });

  search.addEventListener('input', () => {
    filters = { ...filters, query: search.value };
    applyFilters();
  });
  status.addEventListener('change', () => {
    filters = { ...filters, status: status.value as StatusFilter };
    applyFilters();
  });
  ready.addEventListener('change', () => {
    filters = { ...filters, readyOnly: ready.checked };
    applyFilters();
  });
  prio.addEventListener('change', () => {
    filters = { ...filters, priority: prio.value === '' ? null : Number(prio.value) };
    applyFilters();
  });

  function renderRowsMenu(): void {
    rowsList.replaceChildren();
    if (!ctx) return;
    const groups = ctx.model.groups;
    const shown = groups.filter((g) => !collapsed.has(g.item?.id ?? null)).length;
    rowsSummary.textContent = `Rows (${shown}/${groups.length})`;
    const setAll = (open: boolean): void => {
      for (const g of groups) {
        const key = g.item?.id ?? null;
        if (open) collapsed.delete(key);
        else collapsed.add(key);
      }
      persist();
      renderContent();
      renderRowsMenu();
    };
    rowsList.append(
      h(
        'div',
        { class: 'ws-menu-tools' },
        button('Expand all', () => setAll(true)),
        button('Collapse all', () => setAll(false)),
      ),
    );
    for (const g of groups) {
      const key = g.item?.id ?? null;
      const box = h('input', { type: 'checkbox' });
      box.checked = !collapsed.has(key);
      box.addEventListener('change', () => actions.toggleGroup(key));
      rowsList.append(h('label', { class: 'ws-check' }, box, g.item ? `${g.item.title} #${g.item.id}` : 'Ungrouped'));
    }
  }

  function renderTotals(items: WorkItem[]): void {
    const t = tally(items);
    const pct = t.count ? Math.round((100 * t.done) / t.count) : 0;
    const bar = h('span', { class: 'ws-progress', role: 'img', 'aria-label': `${pct}% done` });
    const fill = h('i');
    fill.style.setProperty('--pct', `${pct}%`);
    bar.append(fill);
    const parts = [`${t.done}/${t.count} done`];
    if (data?.profile.fields.points) parts.push(`${t.donePoints}/${t.points} pts`);
    if (t.inProgress) parts.push(`${t.inProgress} in progress`);
    totals.replaceChildren(bar, h('span', {}, parts.join(' · ')));
    totals.title = 'Cards at the current card level, removed items left out';
  }

  function renderPriorities(items: WorkItem[], profile: Profile): void {
    const values = profile.fields.priority ? priorities(items) : [];
    prio.replaceChildren(
      h('option', { value: '' }, 'Priority: any'),
      ...values.map((p) => h('option', { value: String(p) }, `Priority ${p}`)),
    );
    if (filters.priority !== null && !values.includes(filters.priority)) filters = { ...filters, priority: null };
    prio.value = filters.priority === null ? '' : String(filters.priority);
    prio.hidden = values.length === 0;
  }

  function rebuild(): void {
    if (!data) return;
    const { snapshot, profile, fetchedAt } = data;
    const model = buildMap(snapshot, profile, levelOptions(profile, loadLevelPrefs()));
    const byId = new Map(snapshot.items.map((it) => [it.id, it]));
    const l = links(model);
    const cards = cardRows(model).map((r) => r.item);
    const readySet = new Set(cards.filter((c) => isReady(c.id, l, byId)).map((c) => c.id));
    ctx = {
      model,
      profile,
      byId,
      links: l,
      ready: readySet,
      asOf: asOfDate(snapshot.items, fetchedAt),
      // Absent from a snapshot cached by an older version (the extension's, say).
      calendar: snapshot.calendar ?? null,
    };
    fillLevels(profile, model.groupLevel, model.cardLevel);
    renderPriorities(cards, profile);
    renderTotals(cards);
    renderRowsMenu();
    if (selected !== null && !byId.has(selected)) selected = null;
    renderContent();
    select(selected);
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && selected !== null && !document.querySelector('dialog[open]')) select(null);
  });

  renderContent();
  return {
    update(snapshot, profile, fetchedAt) {
      data = { snapshot, profile, fetchedAt };
      rebuild();
    },
  };
}
