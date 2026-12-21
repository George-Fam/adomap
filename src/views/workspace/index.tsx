import {
  Button,
  Checkbox,
  Dropdown,
  Label,
  Menu,
  MenuButton,
  MenuDivider,
  MenuItem,
  MenuItemCheckbox,
  MenuList,
  MenuPopover,
  MenuTrigger,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Option,
  ProgressBar,
  SearchBox,
  Text,
  Toolbar,
  ToolbarDivider,
  Tooltip,
} from '@fluentui/react-components';
import { DismissRegular } from '@fluentui/react-icons';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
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
import type { ContentView, ContentViewProps, ViewActions, ViewContext } from '../contract';
import { LegacyContent } from '../app/bridge';
import { isDialogOpen } from '../app/dialogs';
import { mapOptionsFor, viewContext } from '../context';
import { AttentionView } from '../attention';
import { BlockersView } from '../blockers';
import { MapView } from '../map';
import { OverviewView } from '../overview';
import { renderPanel } from '../panel';
import { RoadmapView } from '../roadmap';
import { renderLanes } from '../roadmap/lanesView';
import { RollupView } from '../rollup';
import { renderSprint } from '../sprint';
import { TableView } from '../table';
import { WavesView } from '../waves';
import { renamedProjects, type ProjectMemoryStore } from './memory';
import { FiltersPopover } from './filtersPopover';
import { useTabIds, ViewTabs, type TabsHandle } from './tabs';
import { CONTROLS, PURPOSE } from './views';

/** What the workspace asks of the host's store. */
export interface WorkspaceHost {
  openItem(id: number): unknown;
  /** History snapshots, or the failure; never rejects. */
  history(request: HistoryRequest): Promise<HistoryResult | AppError>;
}

const VIEW_LABELS = new Map(VIEWS);

/** The data the workspace draws. */
export interface WorkspaceInput {
  snapshot: Snapshot;
  profile: Profile;
  fetchedAt: number | null;
}

const NO_PROJECTS: Settings['projects'] = [];

/** What a project opens with, from what it remembers: its view, levels and filters. */
function openProject(
  memory: ProjectMemoryStore,
  id: string | null,
  input: WorkspaceInput,
  projects: Settings['projects'],
  round: number,
) {
  const m = id === null ? {} : memory.recall(id);
  const filters: Filters = {
    query: '',
    status: m.filters?.status ?? noFilters.status,
    readyOnly: m.filters?.readyOnly ?? noFilters.readyOnly,
    priority: m.filters?.priority ?? noFilters.priority,
  };
  return { id, input, projects, round, first: { view: m.view ?? DEFAULT_VIEW, levels: { ...m.levels }, filters } };
}

/** Below this width the toolbar's level selects and filters go into the Filters popover (#138). */
const NARROW_PX = 900;

/** Whether the element is at most `px` wide, followed as it resizes. */
function useNarrow(ref: RefObject<HTMLElement | null>, px: number): boolean {
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const check = (): void => setNarrow(el.clientWidth <= px);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, px]);
  return narrow;
}

/**
 * The area under the header: toolbar (view tabs, purpose line, search, levels and filters (one
 * popover at narrow widths), the Map's expanded-rows menu, totals), the content view and the
 * detail panel. Survives data refreshes: filters, selection and
 * scroll position stay. On a project switch it opens that project as it was left (#58).
 *
 * `input`: new data or profile rebuild the model and the views, filters and selection kept.
 * `memory`: what each project remembers (#58), over `localStorage` unless given. Without an active
 * project, choices last for the session.
 */
export function Workspace({
  store,
  settings,
  input,
  memory: given,
}: {
  store: WorkspaceHost;
  /** The host's settings: they name the active project, whose memory the workspace uses. */
  settings: Settings | null;
  input: WorkspaceInput;
  memory?: ProjectMemoryStore;
}) {
  const [memory] = useState(() => given ?? createProjectMemory());
  const projects = settings?.projects ?? NO_PROJECTS;
  const activeId = activeProject(settings)?.id ?? null;
  /** The project open, what it opened with (`first`), and the input and projects seen last. */
  const [session, setSession] = useState(() => openProject(memory, activeId, input, projects, 0));
  const [view, setViewState] = useState<ViewMode>(session.first.view);
  const [filters, setFilters] = useState<Filters>(session.first.filters);
  /** The Rows and Cards of the active project, by level name. */
  const [levels, setLevelsState] = useState<LevelPrefs>(session.first.levels);
  const [selected, setSelected] = useState<number | null>(null);
  /** Bumped on every selection, of the same item again too: the view marks it and scrolls to it again. */
  const [selRound, setSelRound] = useState(0);
  const [collapsed, setCollapsedState] = useState<ReadonlySet<number | null>>(() => new Set(loadCollapsed()));
  /** The one-time note after an upgrade (#136): the label of the view it opened on; null: none. */
  const [hint, setHint] = useState<string | null>(() =>
    memory.hasUpgradeHint() ? (VIEW_LABELS.get(session.first.view) ?? session.first.view) : null,
  );
  /** A view opened from the Overview: the focus goes to its tab, scrolled to `anchor` if given. */
  const opened = useRef<{ anchor?: string } | null>(null);
  const tabs = useRef<TabsHandle>(null);
  const tabIds = useTabIds();
  const rowsId = useId();
  const cardsId = useId();
  const ids = useMemo(() => ({ ...tabIds, rows: rowsId, cards: cardsId }), [tabIds, rowsId, cardsId]);
  const toolbar = useRef<HTMLDivElement>(null);
  const narrow = useNarrow(toolbar, NARROW_PX);
  const projectId = session.id;

  // New data or projects: a provisional project id followed to the GUID it took, its memory with
  // it; another active project is opened as it was left: its view, levels and filters. Not the
  // search text or the selection.
  if (session.input !== input || session.projects !== projects) {
    let id = session.id;
    for (const [from, to] of renamedProjects(session.projects, projects)) if (id === from) id = to;
    if (session.input !== input && activeId !== id) {
      const next = openProject(memory, activeId, input, projects, session.round + 1);
      setSession(next);
      setViewState(next.first.view);
      setLevelsState(next.first.levels);
      setFilters(next.first.filters);
      setSelected(null);
    } else {
      setSession({ ...session, id, input, projects });
    }
  }
  // The upgrade hint is shown once: taken when it is.
  useEffect(() => {
    if (hint !== null) memory.takeUpgradeHint();
  }, [memory, hint]);
  // The memory moves with a project that took its GUID.
  const knownBefore = useRef(projects);
  useEffect(() => {
    for (const [from, to] of renamedProjects(knownBefore.current, projects)) memory.rename(from, to);
    knownBefore.current = projects;
  }, [memory, projects]);

  /** Merges `patch` into what the active project remembers. */
  const remember = useCallback(
    (patch: ProjectMemory): void => {
      if (projectId !== null) memory.remember(projectId, patch);
    },
    [memory, projectId],
  );

  const recall = (): ProjectMemory => (projectId === null ? {} : memory.recall(projectId));

  /** The search text is not remembered. */
  function setAndRemember(next: Filters): void {
    setFilters(next);
    remember({ filters: { status: next.status, readyOnly: next.readyOnly, priority: next.priority } });
  }

  const projectName = projects.find((x) => x.id === projectId)?.name;
  // Team lanes (#153): the views stay on the primary team, but the Roadmap and Blockers.
  const wholeProject = (activeProject(settings)?.team ?? '').trim() === '';

  // The model and the toolbar's figures: built again on new data or other levels only.
  const built = useMemo(() => {
    const { snapshot: all, profile, fetchedAt } = input;
    /** The view context of `snapshot`, with the levels of the active project. */
    const contextOf = (snapshot: Snapshot, asOf?: string): ViewContext => {
      const c = viewContext(
        snapshot,
        profile,
        fetchedAt,
        mapOptionsFor(snapshot, profile, levelOptions(profile, levels)),
      );
      return { ...c, asOf: asOf ?? c.asOf, projectName };
    };
    const snapshot = primaryOnly(all, wholeProject);
    const ctx = contextOf(snapshot);
    const cards = cardRows(ctx.model).map((r) => r.item);
    /**
     * With team lanes (#153): every fetched team's items, for the Roadmap, Blockers and the detail
     * panel. Otherwise `ctx`, which holds the primary team's items only.
     */
    const fullCtx: ViewContext = hasLanes(all, wholeProject)
      ? { ...contextOf(all, ctx.asOf), lanes: { snapshot: all, wholeProject } }
      : ctx;
    return {
      ctx,
      fullCtx,
      prios: profile.fields.priority ? priorities(cards) : [],
      totals: totalsOf(cards, ctx.model, snapshot.items, profile),
    };
  }, [input, levels, projectName, wholeProject]);

  // Map's first open in this project: the card level it opened at is kept (#140). Set during the
  // render, remembered once committed (`keptCard`): the render after it no longer sees it unset.
  const [keptCard, setKeptCard] = useState<{ project: string | null; card: string } | null>(null);
  const mapCard =
    view === 'map' && levels.card === undefined ? input.profile.levels[built.ctx.model.cardLevel]?.name : undefined;
  if (mapCard !== undefined) {
    setLevelsState({ ...levels, card: mapCard });
    setKeptCard({ project: projectId, card: mapCard });
  }
  useEffect(() => {
    if (keptCard && keptCard.project !== null) memory.setCardLevel(keptCard.project, keptCard.card);
  }, [memory, keptCard]);

  // A priority the new data lacks is dropped; a selected item it lacks is unselected.
  if (filters.priority !== null && !built.prios.includes(filters.priority)) setFilters({ ...filters, priority: null });
  if (selected !== null && !built.fullCtx.byId.has(selected)) setSelected(null);
  const f = filters;
  const sel = selected !== null && built.fullCtx.byId.has(selected) ? selected : null;

  const visible = useMemo((): ((id: number) => boolean) => {
    // Every team's items for the Roadmap and Blockers, else the primary team's.
    const c = view === 'roadmap' || view === 'blockers' ? built.fullCtx : built.ctx;
    return (id) => {
      const it = c.byId.get(id);
      return it ? matchesFilters(it, f, c.ready.has(id)) : false;
    };
  }, [view, built, f]);

  function setView(v: ViewMode): void {
    if (v === view) return;
    setViewState(v);
    remember({ view: v });
  }

  /** Opens `v` from the Overview, scrolled to `anchor` when given, the focus on its tab. */
  function openView(v: ViewMode, anchor?: string): void {
    if (v === view) {
      tabs.current?.focus?.();
      if (anchor) document.getElementById(anchor)?.scrollIntoView({ block: 'start' });
      return;
    }
    opened.current = { anchor };
    setView(v);
  }

  /** Expands (`open`) or collapses the rows `keys`, and the other way round the rows `others`. */
  const setCollapsed = useCallback((keys: Array<number | null>, open: boolean, others?: Array<number | null>): void => {
    setCollapsedState((cur) => {
      const next = new Set(cur);
      for (const key of keys) {
        if (open) next.delete(key);
        else next.add(key);
      }
      for (const key of others ?? []) {
        if (open) next.add(key);
        else next.delete(key);
      }
      saveCollapsed([...next]);
      return next;
    });
  }, []);

  function clearFilters(): void {
    setAndRemember({ ...noFilters });
  }

  /** Sets the Rows and Cards levels, by index into the profile's levels. */
  const setLevels = useCallback(
    (group: number, card: number): void => {
      const next = { group: input.profile.levels[group]?.name, card: input.profile.levels[card]?.name };
      setLevelsState(next);
      remember({ levels: next });
    },
    [input, remember],
  );

  const actions = useMemo<ViewActions>(
    () => ({
      select: (id) => {
        setSelected(id);
        setSelRound((n) => n + 1);
      },
      openItem: (id) => void store.openItem(id),
      loadHistory: (request) => store.history(request),
      remember,
      setCardLevel: (level) => {
        const g = built.ctx.model.groupLevel;
        if (level >= g) setLevels(g, level);
      },
      toggleGroup: (key) =>
        setCollapsedState((cur) => {
          const next = new Set(cur);
          if (!next.delete(key)) next.add(key);
          saveCollapsed([...next]);
          return next;
        }),
      clearFilters: () => {
        setFilters({ ...noFilters });
        remember({
          filters: { status: noFilters.status, readyOnly: noFilters.readyOnly, priority: noFilters.priority },
        });
      },
    }),
    [store, remember, built, setLevels],
  );

  // Rows collapsed or expanded: the Map draws them in place (focus and scroll kept).
  const mapState = useMemo(() => ({ collapsed }), [collapsed]);
  // Filtering and selection reach the content view without drawing it again: a new box on every
  // selection (`selRound`), of the same item again too.
  const selBox = useMemo(() => ({ id: sel, round: selRound }), [sel, selRound]);
  // After a view opened from the Overview is drawn: the focus on its tab, the part in sight.
  useLayoutEffect(() => {
    const o = opened.current;
    if (!o) return;
    opened.current = null;
    tabs.current?.focus?.();
    if (o.anchor) document.getElementById(o.anchor)?.scrollIntoView({ block: 'start' });
  }, [view]);

  // A popover, menu or list that took the Escape (and so prevented it) keeps the selection.
  const deselect = sel !== null;
  useEffect(() => {
    if (!deselect) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !e.defaultPrevented && !isDialogOpen()) actions.select(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [deselect, actions]);

  // Transition only: the views not converted to React yet, drawn by `renderX(host, ...)`.
  const recallRef = useRef(recall);
  recallRef.current = recall;
  const legacy = useCallback(
    (host: HTMLElement): ContentView => {
      const c = built.ctx;
      const full = built.fullCtx;
      switch (view) {
        case 'roadmap':
          if (full.lanes) return renderLanes(host, full, actions, full.lanes);
          break;
        case 'sprint':
          return renderSprint(host, c, actions, recallRef.current());
      }
      throw new Error(`${view} is drawn by React`);
    },
    [view, built, actions],
  );

  /** The content view of `view`. */
  function content(b: typeof built): ReactNode {
    const props: ContentViewProps = { ctx: b.ctx, actions, visible, selected: selBox };
    const full: ContentViewProps = { ...props, ctx: b.fullCtx };
    switch (view) {
      case 'table':
        return <TableView {...props} />;
      case 'rollup':
        return <RollupView {...props} />;
      case 'attention':
        return <AttentionView {...props} />;
      case 'blockers':
        return <BlockersView {...full} />;
      case 'overview':
        return (
          <OverviewView
            {...props}
            open={(v, anchor) => openView(v, anchor)}
            workingOnly={recall().pace?.workingOnly ?? false}
          />
        );
      case 'map':
        return <MapView {...props} state={mapState} />;
      case 'waves':
        return <WavesView {...props} />;
      case 'roadmap':
        // Several teams fetched: one lane per team (#153).
        return b.fullCtx.lanes ? (
          <LegacyContent render={legacy} visible={visible} selected={selBox} />
        ) : (
          <RoadmapView {...full} />
        );
      default:
        return <LegacyContent render={legacy} visible={visible} selected={selBox} />;
    }
  }

  // Hidden, not disabled, where the view does not use them; their values stay.
  const use = CONTROLS[view];
  const filtering = use.has('filters');
  const model = built.ctx.model;
  const profile = input.profile;
  const vis = visibleLevels(profile);
  const levelName = (i: number): string => profile.levels[i]?.name ?? `Level ${i + 1}`;
  const rowLevels = vis;
  const cardLevels = vis.filter((i) => i >= model.groupLevel);
  const setCount = [f.status !== noFilters.status, f.readyOnly, f.priority !== null].filter(Boolean).length;
  const groups = model.groups;
  const shownRows = groups.filter((g) => !collapsed.has(g.item?.id ?? null)).length;
  const totals = built.totals;

  const levelLabel = (levels: number[], at: number | undefined): string =>
    at === undefined || !levels.includes(at) ? '' : levelName(at);
  const statusLabels: Record<StatusFilter, string> = { all: 'Status: all', open: 'Open', done: 'Done' };
  const prios = built.prios;
  const rowsKeys = groups.map((g) => g.item?.id ?? null);

  const levelControls = (
    <>
      {use.has('rows') && (
        <span className="ws-field">
          <Label htmlFor={ids.rows}>Rows</Label>
          <Dropdown
            id={ids.rows}
            aria-label="Row level"
            disabled={rowLevels.length < 2}
            value={levelLabel(rowLevels, model?.groupLevel)}
            selectedOptions={model ? [String(model.groupLevel)] : []}
            onOptionSelect={(_, d) => {
              const c = built.ctx;
              if (!c || d.optionValue === undefined) return;
              const g = Number(d.optionValue);
              const next = c.model.cardLevel >= g ? c.model.cardLevel : (vis.find((i) => i > g) ?? g);
              setLevels(g, next);
            }}
          >
            {rowLevels.map((i) => (
              <Option key={i} value={String(i)}>
                {levelName(i)}
              </Option>
            ))}
          </Dropdown>
        </span>
      )}
      {use.has('cards') && (
        <span className="ws-field">
          <Label htmlFor={ids.cards}>Cards</Label>
          <Dropdown
            id={ids.cards}
            aria-label="Card level"
            disabled={cardLevels.length < 2}
            value={levelLabel(cardLevels, model?.cardLevel)}
            selectedOptions={model ? [String(model.cardLevel)] : []}
            onOptionSelect={(_, d) => {
              const c = built.ctx;
              if (c && d.optionValue !== undefined) setLevels(c.model.groupLevel, Number(d.optionValue));
            }}
          >
            {cardLevels.map((i) => (
              <Option key={i} value={String(i)}>
                {levelName(i)}
              </Option>
            ))}
          </Dropdown>
        </span>
      )}
    </>
  );

  const filterControls = filtering && (
    <>
      <Dropdown
        className="ws-status"
        aria-label="Status"
        value={statusLabels[f.status]}
        selectedOptions={[f.status]}
        onOptionSelect={(_, d) => {
          if (d.optionValue) setAndRemember({ ...f, status: d.optionValue as StatusFilter });
        }}
      >
        {(Object.keys(statusLabels) as StatusFilter[]).map((v) => (
          <Option key={v} value={v}>
            {statusLabels[v]}
          </Option>
        ))}
      </Dropdown>
      <Tooltip content="Ready to start: open, with no open predecessor" relationship="description">
        <Checkbox
          className="ws-check"
          label="Ready only"
          checked={f.readyOnly}
          onChange={(_, d) => setAndRemember({ ...f, readyOnly: d.checked === true })}
        />
      </Tooltip>
      {/* The first option is "any": without priorities the select stays hidden. */}
      {prios.length > 0 && (
        <Dropdown
          className="ws-priority"
          aria-label="Priority"
          value={f.priority === null ? 'Priority: any' : `Priority ${f.priority}`}
          selectedOptions={[f.priority === null ? '' : String(f.priority)]}
          onOptionSelect={(_, d) => {
            if (d.optionValue === undefined) return;
            setAndRemember({ ...f, priority: d.optionValue === '' ? null : Number(d.optionValue) });
          }}
        >
          <Option value="">Priority: any</Option>
          {prios.map((v) => (
            <Option key={v} value={String(v)}>{`Priority ${v}`}</Option>
          ))}
        </Dropdown>
      )}
    </>
  );

  const search = filtering && (
    <SearchBox
      className="ws-search"
      placeholder="Search title or #id"
      aria-label="Search cards"
      value={f.query}
      onChange={(_, d) => setFilters({ ...f, query: d.value })}
    />
  );

  // The Map's menu of which rows are expanded. "Rows" is the level filter.
  const rowsMenu = use.has('rowsMenu') && (
    <Menu
      checkedValues={{ rows: rowsKeys.filter((k) => !collapsed.has(k)).map(String) }}
      onCheckedValueChange={(_, d) => {
        const on = new Set(d.checkedItems);
        setCollapsed(
          rowsKeys.filter((k) => on.has(String(k))),
          true,
          rowsKeys.filter((k) => !on.has(String(k))),
        );
      }}
    >
      <MenuTrigger disableButtonEnhancement>
        <MenuButton className="ws-menu">
          {model ? `Expanded rows (${shownRows}/${groups.length})` : 'Expanded rows'}
        </MenuButton>
      </MenuTrigger>
      <MenuPopover className="ws-menu-body">
        <MenuList>
          {model && (
            <>
              <MenuItem persistOnClick onClick={() => setCollapsed(rowsKeys, true)}>
                Expand all
              </MenuItem>
              <MenuItem persistOnClick onClick={() => setCollapsed(rowsKeys, false)}>
                Collapse all
              </MenuItem>
              <MenuDivider />
            </>
          )}
          {groups.map((g) => {
            const key = g.item?.id ?? null;
            return (
              <MenuItemCheckbox key={String(key)} name="rows" value={String(key)}>
                {g.item ? `${g.item.title} #${g.item.id}` : 'Ungrouped'}
              </MenuItemCheckbox>
            );
          })}
        </MenuList>
      </MenuPopover>
    </Menu>
  );

  const inPopover = filtering || use.has('rows') || use.has('cards');

  return (
    <div className="ws">
      <div className="ws-toolbar" ref={toolbar}>
        <div className="ws-tabrow">
          <ViewTabs view={view} ids={ids} onPick={setView} ref={tabs} />
          {use.has('totals') && totals && (
            <Tooltip content={totals.title} relationship="description">
              <div className="ws-totals" tabIndex={0}>
                <ProgressBar
                  className="ws-progress"
                  value={totals.pct / 100}
                  thickness="large"
                  aria-label={`${totals.pct}% done`}
                />
                <span>{totals.text}</span>
              </div>
            </Tooltip>
          )}
        </div>
        <div className="ws-ctlrow">
          <Text className="ws-purpose" truncate wrap={false} title={PURPOSE[view]}>
            {PURPOSE[view]}
          </Text>
          {use.size > 0 && (
            <Toolbar className="ws-controls" aria-label="View controls">
              {narrow ? (
                <>
                  {search}
                  {rowsMenu}
                  {/* Inline when wide; one Filters button and popover at narrow widths (#138). Search stays out. */}
                  <FiltersPopover
                    count={setCount}
                    query={f.query !== ''}
                    hidden={!inPopover}
                    narrow
                    onClear={clearFilters}
                  >
                    {levelControls}
                    {filterControls}
                  </FiltersPopover>
                </>
              ) : (
                <>
                  {levelControls}
                  {(use.has('rows') || use.has('cards')) && filtering && <ToolbarDivider />}
                  {search}
                  {filterControls}
                  {rowsMenu && <ToolbarDivider />}
                  {rowsMenu}
                </>
              )}
            </Toolbar>
          )}
        </div>
      </div>
      {hint !== null && (
        <MessageBar intent="info" className="ws-hint">
          <MessageBarBody>{`Opened on ${hint}, your saved view. New: Overview, under Progress, shows where the project stands.`}</MessageBarBody>
          <MessageBarActions
            containerAction={
              <Button
                appearance="transparent"
                aria-label="Dismiss"
                icon={<DismissRegular />}
                onClick={() => setHint(null)}
              />
            }
          >
            <Button
              onClick={() => {
                setHint(null);
                openView('overview');
              }}
            >
              Open Overview
            </Button>
          </MessageBarActions>
        </MessageBar>
      )}
      <div className="ws-body">
        <div className="ws-content" id={ids.panel} role="tabpanel" aria-labelledby={ids.tab.get(view)}>
          <div className="ws-view" key={session.round}>
            {content(built)}
          </div>
        </div>
        <LegacyPanel ctx={built.fullCtx} id={sel} actions={actions} />
      </div>
    </div>
  );
}

/** Transition only: the imperative detail panel, drawn again for every selection. */
function LegacyPanel({ ctx, id, actions }: { ctx: ViewContext; id: number | null; actions: ViewActions }) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (ref.current) renderPanel(ref.current, ctx, id, actions);
  }, [ctx, id, actions]);
  return <aside ref={ref} className="ws-panel" aria-label="Work item details" hidden />;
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
