import type { AppError } from '../../api/generated/AppError';
import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import type { Profile } from '../../api/generated/Profile';
import type { Settings } from '../../api/generated/Settings';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { buildMap, highestLevelWithCards, visibleLevels, type MapOptions } from '../../domain/mapModel';
import { forecastTeams, snapshotTeam } from '../../domain/pace/teamPace';
import { activeProject } from '../../domain/settings';
import { hasLanes, primaryOnly } from '../../domain/teams';
import {
  asOfDate,
  cardRows,
  DEFAULT_VIEW,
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
import { levelOptions, loadCollapsed, saveCollapsed, type LevelPrefs } from '../../state/mapPrefs';
import { createProjectMemory, type ProjectMemory } from '../../state/projectPrefs';
import '../../styles/workspace.css';
import type { ContentView, ViewActions, ViewContext } from '../contract';
import { renderAttention } from '../attention';
import { renderBlockers } from '../blockers';
import { renderMap } from '../map';
import { renderOverview } from '../overview';
import { renderPanel } from '../panel';
import { button, h } from '../shared/dom';
import { renderRoadmap } from '../roadmap';
import { renderRollup } from '../rollup';
import { renderSprint } from '../sprint';
import { renderTable } from '../table';
import { renderWaves } from '../waves';
import { renamedProjects, type ProjectMemoryStore } from './memory';
import { filtersPopover } from './filtersPopover';
import { viewTabs } from './tabs';
import { CONTROLS, PURPOSE } from './views';

/**
 * The area under the header: toolbar (view tabs, purpose line, search, levels and filters (one
 * popover at narrow widths), the Map's expanded-rows menu, totals), the content view and the
 * detail panel. Survives data refreshes: filters, selection and
 * scroll position stay. On a project switch it opens that project as it was left (#58).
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
  /** The host's state: its settings name the active project, whose memory the workspace uses. */
  get(): { snapshot: { settings: Settings | null } | null };
  /** Called on every state change (a project taking its GUID, say). */
  subscribe(listener: () => void): unknown;
}

const VIEW_LABELS = new Map(VIEWS);

/**
 * `memory`: what each project remembers (#58), over `localStorage` unless given. Without an active
 * project, choices last for the session.
 */
export function mountWorkspace(
  container: HTMLElement,
  store: WorkspaceHost,
  memory: ProjectMemoryStore = createProjectMemory(),
): Workspace {
  let view: ViewMode = DEFAULT_VIEW;
  const collapsed = new Set<number | null>(loadCollapsed());
  let filters: Filters = { ...noFilters };
  /** The Rows and Cards of the active project, by level name. */
  let levels: LevelPrefs = {};
  /** The active project's id; null without one. */
  let projectId: string | null = null;
  /** The projects of the last settings seen, to follow a provisional id to its GUID. */
  let known: Settings['projects'] = [];
  /** A project was opened (the first data came). */
  let entered = false;
  let selected: number | null = null;
  let data: { snapshot: Snapshot; profile: Profile; fetchedAt: number | null } | null = null;
  let ctx: ViewContext | null = null;
  /**
   * With team lanes (#153): every fetched team's items, for the Roadmap, Blockers and the detail
   * panel. Otherwise `ctx`, which holds the primary team's items only.
   */
  let fullCtx: ViewContext | null = null;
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
  // The Map's menu of which rows are expanded. "Rows" is the level filter.
  const rowsMenu = h('details', { class: 'ws-menu' });
  const rowsSummary = h('summary', {}, 'Expanded rows');
  const rowsList = h('div', { class: 'ws-menu-body' });
  rowsMenu.append(rowsSummary, rowsList);
  const totals = h('div', { class: 'ws-totals' });
  const main = h('div', { class: 'ws-content' });
  const tabs = viewTabs(main, (v) => setView(v));
  const purpose = h('p', { class: 'ws-purpose' });
  const rowsField = h('label', { class: 'ws-field' }, 'Rows', rowsSel);
  const cardsField = h('label', { class: 'ws-field' }, 'Cards', cardsSel);
  // Inline when wide; one Filters button and popover at narrow widths (#138). Search stays out.
  const filterPop = filtersPopover([rowsField, cardsField, status, readyLabel, prio], () => clearFilters());
  const controls = h('div', { class: 'ws-controls' }, search, filterPop.el, rowsMenu);

  const toolbar = h(
    'div',
    { class: 'ws-toolbar' },
    h('div', { class: 'ws-tabrow' }, tabs.el, totals),
    h('div', { class: 'ws-ctlrow' }, purpose, controls),
  );
  const hint = h('div', { class: 'ws-hint', role: 'status', hidden: true });
  const panel = h('aside', { class: 'ws-panel', 'aria-label': 'Work item details', hidden: true });
  container.replaceChildren(h('div', { class: 'ws' }, toolbar, hint, h('div', { class: 'ws-body' }, main, panel)));

  const actions: ViewActions = {
    select: (id) => select(id),
    openItem: (id) => void store.openItem(id),
    loadHistory: (request) => store.history(request),
    remember: (patch) => remember(patch),
    setCardLevel: (level) => {
      if (ctx && level >= ctx.model.groupLevel) setLevels(ctx.model.groupLevel, level);
    },
    toggleGroup: (key) => {
      if (collapsed.has(key)) collapsed.delete(key);
      else collapsed.add(key);
      saveCollapsed([...collapsed]);
      renderContent();
      renderRowsMenu();
    },
    clearFilters: () => clearFilters(),
  };

  function clearFilters(): void {
    filters = { ...noFilters };
    syncFilterControls();
    rememberFilters();
    applyFilters();
  }

  /** Merges `patch` into what the active project remembers. */
  function remember(patch: ProjectMemory): void {
    if (projectId !== null) memory.remember(projectId, patch);
  }

  function recall(): ProjectMemory {
    return projectId === null ? {} : memory.recall(projectId);
  }

  /** The search text is not remembered. */
  function rememberFilters(): void {
    remember({ filters: { status: filters.status, readyOnly: filters.readyOnly, priority: filters.priority } });
  }

  function syncFilterControls(): void {
    search.value = filters.query;
    status.value = filters.status;
    ready.checked = filters.readyOnly;
    prio.value = filters.priority === null ? '' : String(filters.priority);
    showFilterCount();
  }

  /** The Filters button's badge: how many of Status, Ready only and Priority are set. */
  function showFilterCount(): void {
    const set = [filters.status !== noFilters.status, filters.readyOnly, filters.priority !== null];
    filterPop.setCount(set.filter(Boolean).length, filters.query !== '');
  }

  /** Follows provisional project ids to the GUIDs they took, their memory with them. */
  function syncProjects(): void {
    const projects = store.get().snapshot?.settings?.projects;
    if (!projects) return;
    for (const [from, to] of renamedProjects(known, projects)) {
      memory.rename(from, to);
      if (projectId === from) projectId = to;
    }
    known = projects;
  }

  /** Opens project `id` as it was left: its view, levels and filters. Not the search text or the selection. */
  function enterProject(id: string | null): void {
    projectId = id;
    const m = recall();
    view = m.view ?? DEFAULT_VIEW;
    levels = { ...m.levels };
    filters = {
      query: '',
      status: m.filters?.status ?? noFilters.status,
      readyOnly: m.filters?.readyOnly ?? noFilters.readyOnly,
      priority: m.filters?.priority ?? noFilters.priority,
    };
    selected = null;
    syncFilterControls();
    if (!entered) {
      entered = true;
      // After the first recall, which takes the saved view of 0.5.
      if (memory.takeUpgradeHint()) showHint();
    }
  }

  /** The one-time note after an upgrade that kept the saved view (#136). */
  function showHint(): void {
    const label = VIEW_LABELS.get(view) ?? view;
    hint.replaceChildren(
      h(
        'span',
        {},
        `Opened on ${label}, your saved view. New: Overview, under Progress, shows where the project stands.`,
      ),
      button('Open Overview', () => {
        hint.hidden = true;
        setView('overview');
      }),
      button('Dismiss', () => {
        hint.hidden = true;
      }),
    );
    hint.hidden = false;
  }

  function select(id: number | null): void {
    selected = id !== null && fullCtx?.byId.has(id) ? id : null;
    content?.setSelected(selected);
    if (fullCtx) renderPanel(panel, fullCtx, selected, actions);
    else panel.hidden = true;
  }

  function setView(v: ViewMode): void {
    if (v === view) return;
    view = v;
    remember({ view });
    renderContent();
  }

  /** Opens `v` from the Overview, scrolled to `anchor` when given, the focus on its tab. */
  function openView(v: ViewMode, anchor?: string): void {
    setView(v);
    tabs.focus();
    if (anchor) document.getElementById(anchor)?.scrollIntoView({ block: 'start' });
  }

  /** The context `v` draws: every team's items for the Roadmap and Blockers, else the primary team's. */
  function ctxOf(v: ViewMode): ViewContext | null {
    return v === 'roadmap' || v === 'blockers' ? fullCtx : ctx;
  }

  function visible(): (id: number) => boolean {
    const c = ctxOf(view);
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
    tabs.select(view);
    purpose.textContent = PURPOSE[view];
    purpose.title = PURPOSE[view];
    // Hidden, not disabled, where the view does not use them; their values stay.
    const use = CONTROLS[view];
    rowsField.hidden = !use.has('rows');
    cardsField.hidden = !use.has('cards');
    const filtering = use.has('filters');
    search.hidden = !filtering;
    status.hidden = !filtering;
    readyLabel.hidden = !filtering;
    // The first option is "any": without priorities the select stays hidden.
    prio.hidden = !filtering || prio.options.length < 2;
    filterPop.el.hidden = !filtering && !use.has('rows') && !use.has('cards');
    rowsMenu.hidden = !use.has('rowsMenu');
    totals.hidden = !use.has('totals');
    controls.hidden = use.size === 0;
    const c = ctx;
    if (!c) return;
    if (view === 'map' && levels.card === undefined) {
      // Map's first open in this project: the card level it opened at is kept (#140).
      const name = c.profile.levels[c.model.cardLevel]?.name;
      if (name !== undefined) {
        levels = { ...levels, card: name };
        if (projectId !== null) memory.setCardLevel(projectId, name);
      }
    }
    const full = fullCtx ?? c;
    const host = h('div', { class: 'ws-view' });
    main.append(host);
    const renderers: Record<ViewMode, () => ContentView> = {
      overview: () =>
        renderOverview(host, c, actions, {
          open: (v, anchor) => openView(v, anchor),
          workingOnly: recall().pace?.workingOnly ?? false,
        }),
      rollup: () => renderRollup(host, c, actions),
      roadmap: () => renderRoadmap(host, full, actions),
      waves: () => renderWaves(host, c, actions),
      map: () => renderMap(host, c, { collapsed }, actions),
      table: () => renderTable(host, c, actions),
      blockers: () => renderBlockers(host, full, actions),
      attention: () => renderAttention(host, c, actions),
      sprint: () => renderSprint(host, c, actions, recall()),
    };
    const cv = renderers[view]();
    cv.setFilter(visible());
    cv.setSelected(selected);
    content = cv;
  }

  function applyFilters(): void {
    showFilterCount();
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
    levels = { group: profile.levels[group]?.name, card: profile.levels[card]?.name };
    remember({ levels });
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
    rememberFilters();
    applyFilters();
  });
  ready.addEventListener('change', () => {
    filters = { ...filters, readyOnly: ready.checked };
    rememberFilters();
    applyFilters();
  });
  prio.addEventListener('change', () => {
    filters = { ...filters, priority: prio.value === '' ? null : Number(prio.value) };
    rememberFilters();
    applyFilters();
  });

  function renderRowsMenu(): void {
    rowsList.replaceChildren();
    if (!ctx) return;
    const groups = ctx.model.groups;
    const shown = groups.filter((g) => !collapsed.has(g.item?.id ?? null)).length;
    rowsSummary.textContent = `Expanded rows (${shown}/${groups.length})`;
    const setAll = (open: boolean): void => {
      for (const g of groups) {
        const key = g.item?.id ?? null;
        if (open) collapsed.delete(key);
        else collapsed.add(key);
      }
      saveCollapsed([...collapsed]);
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
    showFilterCount();
  }

  /**
   * The project's levels. Without a Cards choice, the highest level under the rows that has cards
   * (#140), not an empty grid.
   */
  function mapOptions(snapshot: Snapshot, profile: Profile): MapOptions {
    const opts = levelOptions(profile, levels);
    if (opts.cardLevel !== undefined) return opts;
    const group = opts.groupLevel ?? visibleLevels(profile)[0] ?? 0;
    const card = highestLevelWithCards(snapshot, profile, group);
    return card === null ? opts : { ...opts, cardLevel: card };
  }

  /** The view context of `snapshot`, with the levels of the active project. */
  function contextOf(snapshot: Snapshot, profile: Profile, fetchedAt: number | null, asOf?: string): ViewContext {
    const model = buildMap(snapshot, profile, mapOptions(snapshot, profile));
    const byId = new Map(snapshot.items.map((it) => [it.id, it]));
    const l = links(model);
    const cards = cardRows(model).map((r) => r.item);
    const readySet = new Set(cards.filter((c) => isReady(c.id, l, byId)).map((c) => c.id));
    return {
      model,
      profile,
      byId,
      links: l,
      ready: readySet,
      asOf: asOf ?? asOfDate(snapshot.items, fetchedAt),
      // Absent from a snapshot cached by an older version (the extension's, say).
      calendar: snapshot.calendar ?? null,
      forecastTeams: forecastTeams(snapshot) ?? undefined,
      team: snapshotTeam(snapshot),
      projectName: known.find((p) => p.id === projectId)?.name,
    };
  }

  function rebuild(): void {
    if (!data) return;
    const { snapshot: all, profile, fetchedAt } = data;
    // Team lanes (#153): the views stay on the primary team, but the Roadmap and Blockers.
    const wholeProject = (activeProject(store.get().snapshot?.settings)?.team ?? '').trim() === '';
    const snapshot = primaryOnly(all, wholeProject);
    ctx = contextOf(snapshot, profile, fetchedAt);
    const model = ctx.model;
    const cards = cardRows(model).map((r) => r.item);
    fullCtx = hasLanes(all, wholeProject)
      ? { ...contextOf(all, profile, fetchedAt, ctx.asOf), lanes: { snapshot: all, wholeProject } }
      : ctx;
    fillLevels(profile, model.groupLevel, model.cardLevel);
    renderPriorities(cards, profile);
    renderTotals(cards);
    renderRowsMenu();
    if (selected !== null && !fullCtx.byId.has(selected)) selected = null;
    renderContent();
    select(selected);
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && selected !== null && !document.querySelector('dialog[open]')) select(null);
  });

  store.subscribe(syncProjects);
  renderContent();
  return {
    update(snapshot, profile, fetchedAt) {
      syncProjects();
      const id = activeProject(store.get().snapshot?.settings)?.id ?? null;
      if (!entered || id !== projectId) enterProject(id);
      data = { snapshot, profile, fetchedAt };
      rebuild();
    },
  };
}
