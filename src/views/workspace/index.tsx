import type { BurndownUnit } from '../../domain/pace/unit';
import {
  Button,
  Checkbox,
  Dropdown,
  Label,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Option,
  ProgressBar,
  SearchBox,
  Spinner,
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
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
  type RefObject,
} from 'react';
import type { MarkStore } from '../../api/client';
import type { AppError } from '../../api/generated/AppError';
import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import type { Profile } from '../../api/generated/Profile';
import type { Settings } from '../../api/generated/Settings';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { formatNumber, pointsAmount } from '../../domain/pace/stats';
import { anyItem } from '../../domain/linkItems';
import { highestLevelWithCards, visibleLevels, type MapModel } from '../../domain/mapModel';
import { pointedWork } from '../../domain/pace/points';
import { activeProject, EMPTY_OVERLAY } from '../../domain/settings';
import { hasLanes, listedTeam, primaryOnly } from '../../domain/teams';
import {
  cardRows,
  VIEWS,
  matchesFilters,
  noFilters,
  openedView,
  priorities,
  tally,
  type Filters,
  type StatusFilter,
  type ViewMode,
} from '../../domain/workspace';
import { levelOptions, type LevelPrefs } from '../../state/mapPrefs';
import { createProjectMemory, type ProjectMemory } from '../../state/projectPrefs';
import '../../styles/workspace.css';
import type { GroupKey, ViewActions, ViewContext } from '../contract';
import { isDialogOpen } from '../app/dialogs';
import { openReport } from '../app/openDialogs';
import { LoadFailed, loadWhenIdle, usePart } from '../app/part';
import { mapOptionsFor, viewContext } from '../context';
import { renamedProjects, type ProjectMemoryStore } from './memory';
import { FiltersPopover } from './filtersPopover';
import { ALL_PARTS, PANEL_PART, VIEW_PARTS } from './parts';
import { useTabIds, ViewTabs, type TabsHandle } from './tabs';
import { CONTROLS, PURPOSE } from './views';

export interface WorkspaceHost {
  openItem(id: number): unknown;
  history(request: HistoryRequest): Promise<HistoryResult | AppError>;
  saveTeamUnit(team: string, unit: BurndownUnit | null): unknown;
  marks?: MarkStore;
}

const VIEW_LABELS = new Map(VIEWS);

export interface WorkspaceInput {
  snapshot: Snapshot;
  profile: Profile;
  fetchedAt: number | null;
}

const NO_PROJECTS: Settings['projects'] = [];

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
  return {
    id,
    input,
    projects,
    round,
    first: { ...openedView(m.view), levels: { ...m.levels }, filters, collapsed: m.collapsed ?? [] },
  };
}

const NARROW_PX = 900;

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

export function Workspace({
  store,
  settings,
  input,
  dataRound,
  memory: given,
  report,
}: {
  store: WorkspaceHost;
  settings: Settings | null;
  input: WorkspaceInput;
  // Changes when data comes back after there was none: after another team or sign-in.
  dataRound: number;
  memory?: ProjectMemoryStore;
  // Opens the report dialog with what is on screen now: its button is outside, in the header.
  report?: Ref<() => void>;
}) {
  const [memory] = useState(() => given ?? createProjectMemory());
  const projects = settings?.projects ?? NO_PROJECTS;
  const activeId = activeProject(settings)?.id ?? null;
  const [session, setSession] = useState(() => openProject(memory, activeId, input, projects, 0));
  const [view, setViewState] = useState<ViewMode>(session.first.view);
  const [filters, setFilters] = useState<Filters>(session.first.filters);
  const [levels, setLevelsState] = useState<LevelPrefs>(session.first.levels);
  const [selected, setSelected] = useState<number | null>(null);
  // Bumped on every selection (even the same item) so views re-scroll to it.
  const [selRound, setSelRound] = useState(0);
  const [collapsed, setCollapsedState] = useState<ReadonlySet<GroupKey>>(() => new Set(session.first.collapsed));
  const [hint, setHint] = useState<string | null>(() =>
    memory.hasUpgradeHint() ? (VIEW_LABELS.get(session.first.view) ?? session.first.view) : null,
  );
  const viewPart = VIEW_PARTS[view];
  const { value: drawView, failed: viewFailed } = usePart(viewPart);
  const ready = drawView !== undefined;
  const { value: DetailPanel, failed: panelFailed } = usePart(PANEL_PART, selected !== null);
  useEffect(() => {
    if (ready) void loadWhenIdle(ALL_PARTS);
  }, [ready]);
  const focusOnOpen = useRef(false);
  const content = useRef<HTMLDivElement>(null);
  const clicked = useRef<Element | null>(null);
  const focusCard = useRef<((id: number) => void) | null>(null);
  const setFocusCard = useCallback((run: ((id: number) => void) | null): void => {
    focusCard.current = run;
  }, []);
  const [filter, setFilter] = useState<string | undefined>(session.first.filter);
  const tabs = useRef<TabsHandle>(null);
  const tabIds = useTabIds();
  const rowsId = useId();
  const cardsId = useId();
  const ids = useMemo(() => ({ ...tabIds, rows: rowsId, cards: cardsId }), [tabIds, rowsId, cardsId]);
  const toolbar = useRef<HTMLDivElement>(null);
  const narrow = useNarrow(toolbar, NARROW_PX);
  const projectId = session.id;

  const active = activeProject(settings);
  const chosen = useMemo(
    () => JSON.stringify([dataRound, activeId, active?.team.trim() ?? '', active?.overlay ?? null, input.profile]),
    [dataRound, activeId, active, input],
  );
  // Settings arrive before the data they ask for, so what the data is about is noted when the data comes.
  const [arrived, setArrived] = useState({ input, chosen });
  if (arrived.input !== input) setArrived({ input, chosen });
  const subject = `${arrived.chosen} ${chosen}`;

  if (session.input !== input || session.projects !== projects) {
    let id = session.id;
    for (const [from, to] of renamedProjects(session.projects, projects)) if (id === from) id = to;
    if (session.input !== input && activeId !== id) {
      const next = openProject(memory, activeId, input, projects, session.round + 1);
      setSession(next);
      setViewState(next.first.view);
      setLevelsState(next.first.levels);
      setFilters(next.first.filters);
      setCollapsedState(new Set(next.first.collapsed));
      setFilter(next.first.filter);
      setSelected(null);
    } else {
      setSession({ ...session, id, input, projects });
    }
  }
  useEffect(() => {
    if (hint !== null) memory.takeUpgradeHint();
  }, [memory, hint]);
  const knownBefore = useRef(projects);
  useEffect(() => {
    for (const [from, to] of renamedProjects(knownBefore.current, projects)) memory.rename(from, to);
    knownBefore.current = projects;
  }, [memory, projects]);
  useEffect(() => {
    if (projectId !== null) memory.settleView(projectId);
  }, [memory, projectId]);

  const remember = useCallback(
    (patch: ProjectMemory): void => {
      if (projectId !== null) memory.remember(projectId, patch);
    },
    [memory, projectId],
  );

  const recall = (): ProjectMemory => (projectId === null ? {} : memory.recall(projectId));

  function setAndRemember(next: Filters): void {
    setFilters(next);
    remember({ filters: { status: next.status, readyOnly: next.readyOnly, priority: next.priority } });
  }

  const projectName = projects.find((x) => x.id === projectId)?.name;
  const teamUnits = activeProject(settings)?.team_units;
  const teamInScope = (activeProject(settings)?.team ?? '').trim();
  const wholeProject = teamInScope === '';
  const overlay = activeProject(settings)?.overlay ?? EMPTY_OVERLAY;
  const marks = useMemo(
    () =>
      store.marks && projectId !== null
        ? { store: store.marks, projectId, team: teamInScope, overlay, fetchedAt: input.fetchedAt }
        : undefined,
    [store, projectId, teamInScope, overlay, input],
  );

  const built = useMemo(() => {
    const { snapshot: all, profile, fetchedAt } = input;
    const contextOf = (snapshot: Snapshot, asOf?: string): ViewContext => {
      const c = viewContext(
        snapshot,
        profile,
        fetchedAt,
        mapOptionsFor(snapshot, profile, levelOptions(profile, levels)),
        wholeProject,
        teamUnits,
      );
      return { ...c, asOf: asOf ?? c.asOf, projectName };
    };
    const snapshot = primaryOnly(all, profile, wholeProject);
    const ctx = contextOf(snapshot);
    const cards = cardRows(ctx.model).map((r) => r.item);
    // With team lanes, Roadmap and the detail panel need all loaded teams; Attention lists the main team.
    const withLanes = (c: ViewContext): ViewContext => ({
      ...c,
      lanes: { snapshot: { ...all, items: [...c.byId.values()] }, wholeProject },
    });
    const fullCtx = hasLanes(all, wholeProject) ? withLanes({ ...contextOf(all, ctx.asOf), units: ctx.units }) : ctx;
    return {
      // With team lanes, an item from another loaded team can wait on one of this team's items,
      // so links come from all loaded teams while the list keeps the main team.
      ctx: fullCtx === ctx ? ctx : { ...ctx, openItemLinks: fullCtx.openItemLinks },
      fullCtx,
      team: listedTeam(all, wholeProject),
      prios: profile.fields.priority ? priorities(cards) : [],
      totals: totalsOf(cards.filter(ctx.isOwn), ctx.model, ctx.byId.values(), profile),
    };
  }, [input, levels, projectName, wholeProject, teamUnits]);

  if (filters.priority !== null && !built.prios.includes(filters.priority)) setFilters({ ...filters, priority: null });
  const known = selected !== null && anyItem(built.fullCtx, selected) !== undefined;
  if (selected !== null && !known) setSelected(null);
  const f = filters;
  const sel = known ? selected : null;

  const visible = useMemo((): ((id: number) => boolean) => {
    const c = view === 'roadmap' ? built.fullCtx : built.ctx;
    return (id) => {
      const it = c.byId.get(id);
      return it ? matchesFilters(it, f, c.ready.has(id)) : false;
    };
  }, [view, built, f]);

  function setView(v: ViewMode): void {
    if (v === view) return;
    focusOnOpen.current = false;
    setFilter(undefined);
    setViewState(v);
    remember({ view: v });
  }

  function openView(v: ViewMode, open?: string): void {
    if (v === view) {
      tabs.current?.focus?.();
      return;
    }
    setView(v);
    setFilter(open);
    focusOnOpen.current = true;
  }

  const setCollapsed = useCallback(
    (keys: readonly GroupKey[], open: boolean): void => {
      setCollapsedState((cur) => {
        const next = new Set(cur);
        for (const key of keys) {
          if (open) next.delete(key);
          else next.add(key);
        }
        remember({ collapsed: [...next] });
        return next;
      });
    },
    [remember],
  );

  function clearFilters(): void {
    setAndRemember({ ...noFilters });
  }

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
      setTeamUnit: (team, unit) => void store.saveTeamUnit(team, unit),
      remember,
      setCardLevel: (level) => {
        // Cards cannot sit above Rows, so showing a level above Rows moves Rows up with it.
        setLevels(Math.min(built.ctx.model.groupLevel, level), level);
      },
      toggleGroup: (key) =>
        setCollapsedState((cur) => {
          const next = new Set(cur);
          if (!next.delete(key)) next.add(key);
          remember({ collapsed: [...next] });
          return next;
        }),
      setGroupsOpen: (keys, open) => setCollapsed(keys, open),
      clearFilters: () => {
        setFilters({ ...noFilters });
        remember({
          filters: { status: noFilters.status, readyOnly: noFilters.readyOnly, priority: noFilters.priority },
        });
      },
    }),
    [store, remember, built, setLevels, setCollapsed],
  );

  useImperativeHandle(report, () => () => {
    const { loadHistory } = actions;
    const team = teamInScope || null;
    openReport({ ctx: built.ctx, team, fetchedAt: input.fetchedAt, filters, memory: recall(), loadHistory, marks });
  });

  const mapState = useMemo(() => ({ collapsed }), [collapsed]);
  const selBox = useMemo(() => ({ id: sel, round: selRound }), [sel, selRound]);
  useLayoutEffect(() => {
    if (focusOnOpen.current) tabs.current?.focus?.();
    focusOnOpen.current = false;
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

  // A double click starts by selecting a card, which opens the details panel, a modal drawer with a backdrop.
  // The second click then lands on that panel or its backdrop and closes it or presses a button instead.
  // Take that click from the panel and fire dblclick on the element clicked first; each view's onDoubleClick decides whether to react.
  useEffect(() => {
    const onMouse = (e: MouseEvent): void => {
      const inView = e.target instanceof Element && content.current?.contains(e.target) ? e.target : null;
      if (e.detail < 2) {
        if (e.type === 'click') clicked.current = inView;
        return;
      }
      if (!deselect || inView || !clicked.current) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.type === 'click' && e.detail === 2)
        clicked.current.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    };
    document.addEventListener('mousedown', onMouse, true);
    document.addEventListener('click', onMouse, true);
    return () => {
      document.removeEventListener('mousedown', onMouse, true);
      document.removeEventListener('click', onMouse, true);
    };
  }, [deselect]);

  const { before, after } = built.ctx.links;
  const canFocus = view === 'waves' && sel !== null && visible(sel) && (before.has(sel) || after.has(sel));
  const focusChain = (id: number): void => {
    actions.select(null);
    focusCard.current?.(id);
  };

  // Move focus to the selected tab so it is not lost when the Retry button unmounts.
  const focusTab = (): void => tabs.current?.focus?.();

  const use = CONTROLS[view];
  const filtering = use.has('filters');
  const model = built.ctx.model;
  const profile = input.profile;
  const vis = visibleLevels(profile);
  const levelName = (i: number): string => profile.levels[i]?.name ?? `Level ${i + 1}`;
  const rowLevels = vis;
  const cardLevels = vis.filter((i) => i >= model.groupLevel);
  const setCount = [f.status !== noFilters.status, f.readyOnly, f.priority !== null].filter(Boolean).length;
  const totals = built.totals;

  const levelLabel = (levels: number[], at: number | undefined): string =>
    at === undefined || !levels.includes(at) ? '' : levelName(at);
  const statusLabels: Record<StatusFilter, string> = { all: 'Status: all', open: 'Open', done: 'Done' };
  const prios = built.prios;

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
              // Cards at the row level leave nothing to group, so move Cards to the first lower level with
              // cards here; pass iterations: [] so unplanned cards count and a planned row does not win.
              const items = [...(view === 'roadmap' ? built.fullCtx : c).byId.values()];
              const next =
                c.model.cardLevel > g
                  ? c.model.cardLevel
                  : (highestLevelWithCards({ items, iterations: [] }, profile, g) ?? g);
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
      <Tooltip content="Ready to start: open, with no open predecessors" relationship="description">
        <Checkbox
          className="ws-check"
          label="Ready only"
          checked={f.readyOnly}
          onChange={(_, d) => setAndRemember({ ...f, readyOnly: d.checked === true })}
        />
      </Tooltip>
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
      {panelFailed && sel !== null && <LoadFailed part={PANEL_PART} onRetry={focusTab} />}
      <div className="ws-body">
        <div className="ws-content" ref={content} id={ids.panel} role="tabpanel" aria-labelledby={ids.tab.get(view)}>
          <div className="ws-view" key={session.round}>
            {drawView?.({
              props: { ctx: built.ctx, actions, visible, selected: selBox },
              full: { ctx: built.fullCtx, actions, visible, selected: selBox },
              map: mapState,
              filter,
              status: f.status,
              team: built.team,
              openView,
              recall,
              subject,
              marks,
              focusCard: setFocusCard,
            })}
            {viewFailed && <LoadFailed part={viewPart} onRetry={focusTab} />}
            {!ready && !viewFailed && <Spinner className="empty" size="small" label="Loading…" delay={300} />}
          </div>
        </div>
      </div>
      {DetailPanel && (
        <DetailPanel ctx={built.fullCtx} id={sel} actions={actions} onFocus={canFocus ? focusChain : undefined} />
      )}
    </div>
  );
}

function totalsOf(
  items: WorkItem[],
  model: MapModel,
  all: Iterable<WorkItem>,
  profile: Profile,
): { pct: number; text: string; title: string } {
  const t = tally(items);
  const pct = t.count ? Math.round((100 * t.done) / t.count) : 0;
  const parts = [`${t.done}/${t.count} done`];
  let title = 'Cards at the current card level, excluding removed items';
  if (profile.fields.points) {
    // Fall back to points from a lower level when card-level items carry none.
    const below = pointedWork(profile, model, all, new Set(items.map((it) => it.id)));
    const pts = below ? tally(below.items) : t;
    const on = below ? ` (${profile.levels[below.level]?.name ?? ''})` : '';
    parts.push(`${formatNumber(pts.donePoints)}/${pointsAmount(pts.points)}${on}`);
    if (below) title += `; points from their ${profile.levels[below.level]?.name ?? ''}`;
  }
  if (t.inProgress) parts.push(`${t.inProgress} in progress`);
  return { pct, text: parts.join(' · '), title };
}
