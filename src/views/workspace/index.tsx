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
  Spinner,
  Text,
  Toolbar,
  ToolbarDivider,
  Tooltip,
} from '@fluentui/react-components';
import { DismissRegular } from '@fluentui/react-icons';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { AppError } from '../../api/generated/AppError';
import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import type { Profile } from '../../api/generated/Profile';
import type { Settings } from '../../api/generated/Settings';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { anyItem } from '../../domain/linkItems';
import { highestLevelWithCards, visibleLevels, type MapModel } from '../../domain/mapModel';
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
import { levelOptions, type LevelPrefs } from '../../state/mapPrefs';
import { createProjectMemory, type ProjectMemory } from '../../state/projectPrefs';
import '../../styles/workspace.css';
import type { GroupKey, ViewActions, ViewContext } from '../contract';
import { isDialogOpen } from '../app/dialogs';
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
    first: { view: m.view ?? DEFAULT_VIEW, levels: { ...m.levels }, filters, collapsed: m.collapsed ?? [] },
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
  memory: given,
}: {
  store: WorkspaceHost;
  settings: Settings | null;
  input: WorkspaceInput;
  memory?: ProjectMemoryStore;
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
  const [filter, setFilter] = useState<string>();
  const tabs = useRef<TabsHandle>(null);
  const tabIds = useTabIds();
  const rowsId = useId();
  const cardsId = useId();
  const ids = useMemo(() => ({ ...tabIds, rows: rowsId, cards: cardsId }), [tabIds, rowsId, cardsId]);
  const toolbar = useRef<HTMLDivElement>(null);
  const narrow = useNarrow(toolbar, NARROW_PX);
  const projectId = session.id;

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
      setFilter(undefined);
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
  const wholeProject = (activeProject(settings)?.team ?? '').trim() === '';

  const built = useMemo(() => {
    const { snapshot: all, profile, fetchedAt } = input;
    const contextOf = (snapshot: Snapshot, asOf?: string): ViewContext => {
      const c = viewContext(
        snapshot,
        profile,
        fetchedAt,
        mapOptionsFor(snapshot, profile, levelOptions(profile, levels)),
      );
      return { ...c, asOf: asOf ?? c.asOf, projectName };
    };
    const snapshot = primaryOnly(all, profile, wholeProject);
    const ctx = contextOf(snapshot);
    const cards = cardRows(ctx.model).map((r) => r.item);
    // With team lanes, include all fetched teams for Roadmap, Blockers and the detail panel.
    const withLanes = (c: ViewContext): ViewContext => ({
      ...c,
      lanes: { snapshot: { ...all, items: [...c.byId.values()] }, wholeProject },
    });
    const fullCtx = hasLanes(all, wholeProject) ? withLanes(contextOf(all, ctx.asOf)) : ctx;
    return {
      // With team lanes, an item from another loaded team can wait on one of this team's items,
      // so links come from all loaded teams while the list keeps the main team.
      ctx: fullCtx === ctx ? ctx : { ...ctx, openItemLinks: fullCtx.openItemLinks },
      fullCtx,
      prios: profile.fields.priority ? priorities(cards) : [],
      totals: totalsOf(cards, ctx.model, ctx.byId.values(), profile),
    };
  }, [input, levels, projectName, wholeProject]);

  // Persist Map's auto-picked card level on first open; set during render so the next render sees it.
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

  if (filters.priority !== null && !built.prios.includes(filters.priority)) setFilters({ ...filters, priority: null });
  const known = selected !== null && anyItem(built.fullCtx, selected) !== undefined;
  if (selected !== null && !known) setSelected(null);
  const f = filters;
  const sel = known ? selected : null;

  const visible = useMemo((): ((id: number) => boolean) => {
    const c = view === 'roadmap' || view === 'blockers' ? built.fullCtx : built.ctx;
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
    (keys: readonly GroupKey[], open: boolean, others?: readonly GroupKey[]): void => {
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
      {panelFailed && sel !== null && <LoadFailed part={PANEL_PART} onRetry={focusTab} />}
      <div className="ws-body">
        <div className="ws-content" id={ids.panel} role="tabpanel" aria-labelledby={ids.tab.get(view)}>
          <div className="ws-view" key={session.round}>
            {drawView?.({
              props: { ctx: built.ctx, actions, visible, selected: selBox },
              full: { ctx: built.fullCtx, actions, visible, selected: selBox },
              map: mapState,
              filter,
              openView,
              recall,
            })}
            {viewFailed && <LoadFailed part={viewPart} onRetry={focusTab} />}
            {!ready && !viewFailed && <Spinner className="empty" size="small" label="Loading…" delay={300} />}
          </div>
        </div>
      </div>
      {DetailPanel && <DetailPanel ctx={built.fullCtx} id={sel} actions={actions} />}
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
    parts.push(`${pts.donePoints}/${pts.points} pts${on}`);
    if (below) title += `; points from their ${profile.levels[below.level]?.name ?? ''}`;
  }
  if (t.inProgress) parts.push(`${t.inProgress} in progress`);
  return { pct, text: parts.join(' · '), title };
}
