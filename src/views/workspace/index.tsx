import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { AppError } from '../../api/generated/AppError';
import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import type { Profile } from '../../api/generated/Profile';
import type { Settings } from '../../api/generated/Settings';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { visibleLevels, type MapModel } from '../../domain/mapModel';
import { pointedWork } from '../../domain/pace/points';
import { activeProject } from '../../domain/settings';
import { hasLanes, primaryOnly } from '../../domain/teams';
import {
  cardRows,
  DEFAULT_VIEW,
  VIEWS,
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
import { mapOptionsFor, viewContext } from '../context';
import { renderAttention } from '../attention';
import { renderBlockers } from '../blockers';
import { renderMap, type MapContentView } from '../map';
import { renderOverview } from '../overview';
import { renderPanel } from '../panel';
import { Imperative, mount } from '../shared/preact';
import { renderRoadmap } from '../roadmap';
import { renderRollup } from '../rollup';
import { renderSprint } from '../sprint';
import { renderTable } from '../table';
import { renderWaves } from '../waves';
import { renamedProjects, type ProjectMemoryStore } from './memory';
import { FiltersPopover } from './filtersPopover';
import { useTabIds, ViewTabs, type TabsHandle } from './tabs';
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

/** The data the workspace draws. */
interface Data {
  snapshot: Snapshot;
  profile: Profile;
  fetchedAt: number | null;
}

/** The setter `mountWorkspace` calls, assigned by the component while it renders. */
interface Handle {
  update?: Workspace['update'];
}

/**
 * `memory`: what each project remembers (#58), over `localStorage` unless given. Without an active
 * project, choices last for the session.
 */
export function mountWorkspace(
  container: HTMLElement,
  store: WorkspaceHost,
  memory: ProjectMemoryStore = createProjectMemory(),
): Workspace {
  const handle: Handle = {};
  mount(container, <WorkspaceView store={store} memory={memory} handle={handle} />);
  return {
    update(snapshot, profile, fetchedAt) {
      handle.update?.(snapshot, profile, fetchedAt);
    },
  };
}

function WorkspaceView({
  store,
  memory,
  handle,
}: {
  store: WorkspaceHost;
  memory: ProjectMemoryStore;
  handle: Handle;
}) {
  const [view, setViewState] = useState<ViewMode>(DEFAULT_VIEW);
  const [filters, setFilters] = useState<Filters>({ ...noFilters });
  const [selected, setSelected] = useState<number | null>(null);
  /** Bumped on every selection, of the same item again too: the view marks it and scrolls to it again. */
  const [selRound, setSelRound] = useState(0);
  const [data, setData] = useState<Data | null>(null);
  /** Bumped when the levels change: the model is built again. */
  const [levelsVer, setLevelsVer] = useState(0);
  /** Bumped when a Map row is collapsed or expanded: the Map draws its rows again, in place. */
  const [collapsedVer, setCollapsedVer] = useState(0);
  /** The one-time note after an upgrade (#136): the label of the view it opened on; null: none. */
  const [hint, setHint] = useState<string | null>(null);
  const collapsed = useRef(new Set<number | null>(loadCollapsed())).current;
  const p = useRef({
    /** The active project's id; null without one. */
    projectId: null as string | null,
    /** The projects of the last settings seen, to follow a provisional id to its GUID. */
    known: [] as Settings['projects'],
    /** A project was opened (the first data came). */
    entered: false,
    /** The Rows and Cards of the active project, by level name. */
    levels: {} as LevelPrefs,
    /** A view opened from the Overview: the focus goes to its tab, scrolled to `anchor` if given. */
    opened: null as { anchor?: string } | null,
  }).current;
  const content = useRef<ContentView | null>(null);
  /** The Map, while it is the content view: told when rows are collapsed or expanded. */
  const mapView = useRef<MapContentView | null>(null);
  const panel = useRef<HTMLElement>(null);
  const tabs = useRef<TabsHandle>({}).current;
  const ids = useTabIds();

  /** Merges `patch` into what the active project remembers. */
  function remember(patch: ProjectMemory): void {
    if (p.projectId !== null) memory.remember(p.projectId, patch);
  }

  function recall(): ProjectMemory {
    return p.projectId === null ? {} : memory.recall(p.projectId);
  }

  /** The search text is not remembered. */
  function setAndRemember(next: Filters): void {
    setFilters(next);
    remember({ filters: { status: next.status, readyOnly: next.readyOnly, priority: next.priority } });
  }

  /** Follows provisional project ids to the GUIDs they took, their memory with them. */
  function syncProjects(): void {
    const projects = store.get().snapshot?.settings?.projects;
    if (!projects) return;
    for (const [from, to] of renamedProjects(p.known, projects)) {
      memory.rename(from, to);
      if (p.projectId === from) p.projectId = to;
    }
    p.known = projects;
  }

  /** Opens project `id` as it was left: its view, levels and filters. Not the search text or the selection. */
  function enterProject(id: string | null): void {
    p.projectId = id;
    const m = recall();
    const v = m.view ?? DEFAULT_VIEW;
    setViewState(v);
    p.levels = { ...m.levels };
    setLevelsVer((n) => n + 1);
    setFilters({
      query: '',
      status: m.filters?.status ?? noFilters.status,
      readyOnly: m.filters?.readyOnly ?? noFilters.readyOnly,
      priority: m.filters?.priority ?? noFilters.priority,
    });
    setSelected(null);
    if (!p.entered) {
      p.entered = true;
      // After the first recall, which takes the saved view of 0.5.
      if (memory.takeUpgradeHint()) setHint(VIEW_LABELS.get(v) ?? v);
    }
  }

  handle.update = (snapshot, profile, fetchedAt) => {
    syncProjects();
    const id = activeProject(store.get().snapshot?.settings)?.id ?? null;
    if (!p.entered || id !== p.projectId) enterProject(id);
    setData({ snapshot, profile, fetchedAt });
  };

  useLayoutEffect(() => {
    const off = store.subscribe(syncProjects);
    return typeof off === 'function' ? (off as () => void) : undefined;
  }, []);

  /** The view context of `snapshot`, with the levels of the active project. */
  function contextOf(snapshot: Snapshot, profile: Profile, fetchedAt: number | null, asOf?: string): ViewContext {
    const c = viewContext(
      snapshot,
      profile,
      fetchedAt,
      mapOptionsFor(snapshot, profile, levelOptions(profile, p.levels)),
    );
    return { ...c, asOf: asOf ?? c.asOf, projectName: p.known.find((x) => x.id === p.projectId)?.name };
  }

  // The model and the toolbar's figures: built again on new data or other levels only.
  const built = useMemo(() => {
    if (!data) return null;
    const { snapshot: all, profile, fetchedAt } = data;
    // Team lanes (#153): the views stay on the primary team, but the Roadmap and Blockers.
    const wholeProject = (activeProject(store.get().snapshot?.settings)?.team ?? '').trim() === '';
    const snapshot = primaryOnly(all, wholeProject);
    const ctx = contextOf(snapshot, profile, fetchedAt);
    const cards = cardRows(ctx.model).map((r) => r.item);
    /**
     * With team lanes (#153): every fetched team's items, for the Roadmap, Blockers and the detail
     * panel. Otherwise `ctx`, which holds the primary team's items only.
     */
    const fullCtx: ViewContext = hasLanes(all, wholeProject)
      ? { ...contextOf(all, profile, fetchedAt, ctx.asOf), lanes: { snapshot: all, wholeProject } }
      : ctx;
    return {
      ctx,
      fullCtx,
      prios: profile.fields.priority ? priorities(cards) : [],
      totals: totalsOf(cards, ctx.model, snapshot.items, profile),
    };
  }, [data, levelsVer]);

  // A priority the new data lacks is dropped; a selected item it lacks is unselected.
  const f =
    built && filters.priority !== null && !built.prios.includes(filters.priority)
      ? { ...filters, priority: null }
      : filters;
  const sel = selected !== null && built?.fullCtx.byId.has(selected) ? selected : null;
  useLayoutEffect(() => {
    if (f !== filters) setFilters(f);
    if (sel !== selected) setSelected(sel);
  });

  /** The context `v` draws: every team's items for the Roadmap and Blockers, else the primary team's. */
  const ctxOf = (v: ViewMode): ViewContext | null =>
    (v === 'roadmap' || v === 'blockers' ? built?.fullCtx : built?.ctx) ?? null;

  const visible = useMemo((): ((id: number) => boolean) => {
    const c = ctxOf(view);
    if (!c) return () => true;
    return (id) => {
      const it = c.byId.get(id);
      return it ? matchesFilters(it, f, c.ready.has(id)) : false;
    };
  }, [view, built, f]);

  /** What the actions and listeners read: the latest render's values. */
  const latest = useRef({ view, data, built, visible, sel }).current;
  Object.assign(latest, { view, data, built, visible, sel });

  function setView(v: ViewMode): void {
    if (v === latest.view) return;
    latest.view = v;
    setViewState(v);
    remember({ view: v });
  }

  /** Opens `v` from the Overview, scrolled to `anchor` when given, the focus on its tab. */
  function openView(v: ViewMode, anchor?: string): void {
    if (v === latest.view) {
      tabs.focus?.();
      if (anchor) document.getElementById(anchor)?.scrollIntoView({ block: 'start' });
      return;
    }
    p.opened = { anchor };
    setView(v);
  }

  function setCollapsed(keys: Array<number | null>, open: boolean): void {
    for (const key of keys) {
      if (open) collapsed.delete(key);
      else collapsed.add(key);
    }
    saveCollapsed([...collapsed]);
    setCollapsedVer((n) => n + 1);
  }

  function clearFilters(): void {
    setAndRemember({ ...noFilters });
  }

  const actions = useRef<ViewActions>({
    select: (id) => {
      setSelected(id !== null && latest.built?.fullCtx.byId.has(id) ? id : null);
      setSelRound((n) => n + 1);
    },
    openItem: (id) => void store.openItem(id),
    loadHistory: (request) => store.history(request),
    remember: (patch) => remember(patch),
    setCardLevel: (level) => {
      const c = latest.built?.ctx;
      if (c && level >= c.model.groupLevel) setLevels(c.model.groupLevel, level);
    },
    toggleGroup: (key) => setCollapsed([key], collapsed.has(key)),
    clearFilters: () => clearFilters(),
  }).current;

  function setLevels(group: number, card: number): void {
    const profile = latest.data?.profile;
    if (!profile) return;
    p.levels = { group: profile.levels[group]?.name, card: profile.levels[card]?.name };
    remember({ levels: p.levels });
    setLevelsVer((n) => n + 1);
  }

  // Rows collapsed or expanded: the Map draws them in place (focus and scroll kept).
  useLayoutEffect(() => mapView.current?.refresh(), [collapsedVer]);
  // Filtering and selection reach the content view without drawing it again.
  useLayoutEffect(() => {
    content.current?.setFilter(visible);
  }, [visible]);
  useLayoutEffect(() => {
    content.current?.setSelected(sel);
    if (!panel.current) return;
    if (built) renderPanel(panel.current, built.fullCtx, sel, actions);
    else panel.current.hidden = true;
  }, [sel, built, selRound]);
  // After a view opened from the Overview is drawn: the focus on its tab, the part in sight.
  useLayoutEffect(() => {
    const opened = p.opened;
    if (!opened) return;
    p.opened = null;
    tabs.focus?.();
    if (opened.anchor) document.getElementById(opened.anchor)?.scrollIntoView({ block: 'start' });
  }, [view]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && latest.sel !== null && !document.querySelector('dialog[open]')) actions.select(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  /** Draws the content view into `host`; returns its teardown. */
  function drawContent(host: HTMLElement): (() => void) | undefined {
    const b = latest.built;
    if (!b) return undefined;
    const c = b.ctx;
    if (view === 'map' && p.levels.card === undefined) {
      // Map's first open in this project: the card level it opened at is kept (#140).
      const name = c.profile.levels[c.model.cardLevel]?.name;
      if (name !== undefined) {
        p.levels = { ...p.levels, card: name };
        if (p.projectId !== null) memory.setCardLevel(p.projectId, name);
      }
    }
    const full = b.fullCtx;
    const renderers: Record<ViewMode, () => ContentView> = {
      overview: () =>
        renderOverview(host, c, actions, {
          open: (v, anchor) => openView(v, anchor),
          workingOnly: recall().pace?.workingOnly ?? false,
        }),
      rollup: () => renderRollup(host, c, actions),
      roadmap: () => renderRoadmap(host, full, actions),
      waves: () => renderWaves(host, c, actions),
      map: () => (mapView.current = renderMap(host, c, { collapsed }, actions)),
      table: () => renderTable(host, c, actions),
      blockers: () => renderBlockers(host, full, actions),
      attention: () => renderAttention(host, c, actions),
      sprint: () => renderSprint(host, c, actions, recall()),
    };
    const cv = renderers[view]();
    cv.setFilter(latest.visible);
    cv.setSelected(latest.sel);
    content.current = cv;
    return () => {
      cv.destroy();
      content.current = null;
      mapView.current = null;
    };
  }

  // Hidden, not disabled, where the view does not use them; their values stay.
  const use = CONTROLS[view];
  const filtering = use.has('filters');
  const model = built?.ctx.model;
  const profile = data?.profile;
  const vis = profile ? visibleLevels(profile) : [];
  const levelName = (i: number): string => profile?.levels[i]?.name ?? `Level ${i + 1}`;
  const rowLevels = vis;
  const cardLevels = model ? vis.filter((i) => i >= model.groupLevel) : [];
  const setCount = [f.status !== noFilters.status, f.readyOnly, f.priority !== null].filter(Boolean).length;
  const groups = model?.groups ?? [];
  const shownRows = groups.filter((g) => !collapsed.has(g.item?.id ?? null)).length;
  const totals = built?.totals;

  return (
    <div class="ws">
      <div class="ws-toolbar">
        <div class="ws-tabrow">
          <ViewTabs view={view} ids={ids} onPick={setView} handle={tabs} />
          <div class="ws-totals" hidden={!use.has('totals')} title={totals?.title}>
            {totals && (
              <>
                <span class="ws-progress" role="img" aria-label={`${totals.pct}% done`}>
                  <i style={{ '--pct': `${totals.pct}%` }} />
                </span>
                <span>{totals.text}</span>
              </>
            )}
          </div>
        </div>
        <div class="ws-ctlrow">
          <p class="ws-purpose" title={PURPOSE[view]}>
            {PURPOSE[view]}
          </p>
          <div class="ws-controls" hidden={use.size === 0}>
            <input
              type="search"
              placeholder="Search title or #id"
              aria-label="Search cards"
              hidden={!filtering}
              value={f.query}
              onInput={(e) => setFilters({ ...f, query: (e.currentTarget as HTMLInputElement).value })}
            />
            {/* Inline when wide; one Filters button and popover at narrow widths (#138). Search stays out. */}
            <FiltersPopover
              count={setCount}
              query={f.query !== ''}
              hidden={!filtering && !use.has('rows') && !use.has('cards')}
              onClear={clearFilters}
            >
              <label class="ws-field" hidden={!use.has('rows')}>
                Rows
                <select
                  aria-label="Row level"
                  disabled={rowLevels.length < 2}
                  value={model ? String(model.groupLevel) : undefined}
                  onChange={(e) => {
                    const c = latest.built?.ctx;
                    if (!c) return;
                    const g = Number((e.currentTarget as HTMLSelectElement).value);
                    const next = c.model.cardLevel >= g ? c.model.cardLevel : (vis.find((i) => i > g) ?? g);
                    setLevels(g, next);
                  }}
                >
                  {rowLevels.map((i) => (
                    <option key={i} value={String(i)}>
                      {levelName(i)}
                    </option>
                  ))}
                </select>
              </label>
              <label class="ws-field" hidden={!use.has('cards')}>
                Cards
                <select
                  aria-label="Card level"
                  disabled={cardLevels.length < 2}
                  value={model ? String(model.cardLevel) : undefined}
                  onChange={(e) => {
                    const c = latest.built?.ctx;
                    if (c) setLevels(c.model.groupLevel, Number((e.currentTarget as HTMLSelectElement).value));
                  }}
                >
                  {cardLevels.map((i) => (
                    <option key={i} value={String(i)}>
                      {levelName(i)}
                    </option>
                  ))}
                </select>
              </label>
              <select
                aria-label="Status"
                hidden={!filtering}
                value={f.status}
                onChange={(e) =>
                  setAndRemember({ ...f, status: (e.currentTarget as HTMLSelectElement).value as StatusFilter })
                }
              >
                <option value="all">Status: all</option>
                <option value="open">Open</option>
                <option value="done">Done</option>
              </select>
              <label class="ws-check" title="Ready to start: open, with no open predecessor" hidden={!filtering}>
                <input
                  type="checkbox"
                  checked={f.readyOnly}
                  onChange={(e) => setAndRemember({ ...f, readyOnly: (e.currentTarget as HTMLInputElement).checked })}
                />
                Ready only
              </label>
              {/* The first option is "any": without priorities the select stays hidden. */}
              <select
                aria-label="Priority"
                hidden={!filtering || (built?.prios.length ?? 0) === 0}
                value={f.priority === null ? '' : String(f.priority)}
                onChange={(e) => {
                  const v = (e.currentTarget as HTMLSelectElement).value;
                  setAndRemember({ ...f, priority: v === '' ? null : Number(v) });
                }}
              >
                <option value="">Priority: any</option>
                {(built?.prios ?? []).map((v) => (
                  <option key={v} value={String(v)}>{`Priority ${v}`}</option>
                ))}
              </select>
            </FiltersPopover>
            {/* The Map's menu of which rows are expanded. "Rows" is the level filter. */}
            <details class="ws-menu" hidden={!use.has('rowsMenu')}>
              <summary>{model ? `Expanded rows (${shownRows}/${groups.length})` : 'Expanded rows'}</summary>
              <div class="ws-menu-body">
                {model && (
                  <div class="ws-menu-tools">
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsed(
                          groups.map((g) => g.item?.id ?? null),
                          true,
                        )
                      }
                    >
                      Expand all
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsed(
                          groups.map((g) => g.item?.id ?? null),
                          false,
                        )
                      }
                    >
                      Collapse all
                    </button>
                  </div>
                )}
                {groups.map((g) => {
                  const key = g.item?.id ?? null;
                  return (
                    <label key={String(key)} class="ws-check">
                      <input type="checkbox" checked={!collapsed.has(key)} onChange={() => actions.toggleGroup(key)} />
                      {g.item ? `${g.item.title} #${g.item.id}` : 'Ungrouped'}
                    </label>
                  );
                })}
              </div>
            </details>
          </div>
        </div>
      </div>
      <div class="ws-hint" role="status" hidden={hint === null}>
        {hint !== null && (
          <>
            <span>{`Opened on ${hint}, your saved view. New: Overview, under Progress, shows where the project stands.`}</span>
            <button
              type="button"
              onClick={() => {
                setHint(null);
                openView('overview');
              }}
            >
              Open Overview
            </button>
            <button type="button" onClick={() => setHint(null)}>
              Dismiss
            </button>
          </>
        )}
      </div>
      <div class="ws-body">
        <div class="ws-content" id={ids.panel} role="tabpanel" aria-labelledby={ids.tab.get(view)}>
          {built && <Imperative class="ws-view" deps={[view, built]} build={drawContent} />}
        </div>
        {/* Drawn by `renderPanel`, which shows and hides it. */}
        <aside class="ws-panel" aria-label="Work item details" hidden ref={panel} />
      </div>
    </div>
  );
}

/** The toolbar's totals of the cards: the progress bar, its line and its tooltip. */
function totalsOf(
  items: WorkItem[],
  model: MapModel,
  all: Iterable<WorkItem>,
  profile: Profile,
): { pct: number; text: string; title: string } {
  const t = tally(items);
  const pct = t.count ? Math.round((100 * t.done) / t.count) : 0;
  const parts = [`${t.done}/${t.count} done`];
  let title = 'Cards at the current card level, removed items left out';
  if (profile.fields.points) {
    // The cards carry no points but a level below them does: its points, as the Sprint view counts them.
    const below = pointedWork(profile, model, all, new Set(items.map((it) => it.id)));
    const pts = below ? tally(below.items) : t;
    const on = below ? ` (${profile.levels[below.level]?.name ?? ''})` : '';
    parts.push(`${pts.donePoints}/${pts.points} pts${on}`);
    if (below) title += `; points from their ${profile.levels[below.level]?.name ?? ''}`;
  }
  if (t.inProgress) parts.push(`${t.inProgress} in progress`);
  return { pct, text: parts.join(' · '), title };
}
