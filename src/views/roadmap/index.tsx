import {
  buttonClassNames,
  Caption1,
  Checkbox,
  makeStyles,
  shorthands,
  tokens,
  Toolbar,
  ToolbarButton,
  ToolbarGroup,
  ToolbarToggleButton,
  Tooltip,
} from '@fluentui/react-components';
import { FlowRegular, ScaleFitRegular, WarningRegular, ZoomInRegular, ZoomOutRegular } from '@fluentui/react-icons';
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { WorkItem } from '../../api/generated/WorkItem';
import { byDate, columnPlacer, withSpanColumns } from '../../domain/cardSpan';
import type { MapColumn, MapModel } from '../../domain/mapModel';
import { findConflicts, type Conflict } from '../../domain/roadmapConflicts';
import { defaultTeamAxis, type TeamAxis } from '../../domain/teamAxis';
import { childrenIndex, isDone, openEdges, type StatusFilter } from '../../domain/workspace';
import type { ContentViewProps, GroupKey, MapViewState, ViewActions, ViewContext } from '../contract';
import '../../styles/roadmap.css';
import {
  boardTime,
  columnTimings,
  computeCard,
  isUndated,
  plannedIn,
  targetPlacer,
  type ColumnTiming,
  type RoadmapCard,
  type TargetPlace,
} from './model';
import { DONE_BY_FILTER, showsDone } from '../shared/doneFilter';
import { SATISFIED_NOTE } from '../shared/graph';
import { attachDeps, ConflictMark, type Deps } from './deps';
import { boardFacts } from './facts';
import { FoldButtons, groupKey, useFold } from './fold';
import { type GroupCard, GroupHead, groupProgress } from './group';
import { plural, shortRange } from '../shared/format';
import { BoardTip, type TipOf } from '../shared/boardTip';
import { plainFacts, type CardFacts } from '../shared/cardFacts';
import { dragToPan } from '../shared/pan';
import { EmptyState, NoCards, NoMatch } from '../shared/ui';
import { targetText, type TargetText } from '../shared/dueText';
import { BlockedMark, TargetLegend, UndatedNote, UnknownTargets, waveBadges, type WaveBadges } from './marks';

type Props = ContentViewProps & { state: MapViewState; status: StatusFilter };

const BASE_COL = 150;
const LABEL_W = 260;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2;
// A remount within this window is treated as a data refresh so scroll position is kept.
const REFRESH_MS = 1500;
let kept: { left: number; at: number; project: string | undefined } | null = null;
// Kept at module scope so refreshes do not reset the toggle.
let allArrowsPref = false;

const crit = {
  color: 'var(--crit)',
  ...shorthands.borderColor('var(--crit)'),
  [`& .${buttonClassNames.icon}`]: { color: 'var(--crit)' },
};
const useStyles = makeStyles({
  conflicts: {
    ...shorthands.border(tokens.strokeWidthThin, 'solid', 'var(--crit)'),
    fontWeight: tokens.fontWeightBold,
    ...crit,
    ':hover': crit,
    ':hover:active': crit,
  },
});

const place = (first: number, last: number): string => `${first + 2} / ${last + 3}`;

interface Row {
  card: WorkItem;
  data: RoadmapCard;
  target: TargetText | null;
  mark: TargetPlace | null;
}

interface Plan {
  model: MapModel;
  axis: TeamAxis | null;
  cols: readonly MapColumn[];
  timings: ColumnTiming[];
  undated: boolean;
  cardCount: number;
  conflicts: Conflict[];
  grouped: boolean;
  groups: Array<{ key: string; item: WorkItem | null; rows: Row[] }>;
}

function plan(ctx: ViewContext): Plan {
  const { profile, asOf } = ctx;
  const axis = defaultTeamAxis(ctx.model, ctx.forecastTeams);
  const kids = childrenIndex(ctx.byId.values());
  const full = byDate(axis?.model ?? ctx.model);
  const model = withSpanColumns(full, kids, axis?.placeOn(full.columns));
  const placeOf = axis?.placeOn(model.columns) ?? columnPlacer(model.columns);
  const cols = model.columns;
  const n = cols.length;
  const cardCount = model.groups.reduce((k, g) => k + g.cells.reduce((m, c) => m + c.length, 0), 0);
  const dataById = new Map<number, RoadmapCard>();
  for (const g of model.groups)
    for (const c of g.cells.flat()) dataById.set(c.id, computeCard(c, kids, cols, profile, placeOf));
  const timeOf = boardTime(axis, cols);
  const planned = new Map(
    model.groups.flatMap((g) => g.cells.flat()).map((c) => [c.id, plannedIn(c, kids, timeOf)] as const),
  );
  const conflicts = findConflicts(openEdges(model), planned);
  const undated = isUndated(cols);
  const placeTarget = targetPlacer(cols);
  const rowOf = (card: WorkItem): Row => {
    const target = targetText(card, ctx.sprints, asOf);
    const date = target?.day.date;
    const at = target?.day.sprint == null ? 'dayStart' : 'dayEnd';
    // The end of the sprint says nothing more about a done card, and on a big board most cards are done.
    const drawn = date && !undated && (at === 'dayStart' || !isDone(card));
    const mark = drawn ? placeTarget(date, at) : null;
    return { card, data: dataById.get(card.id) as RoadmapCard, target, mark };
  };
  const groups = model.groups.map((g, gi) => {
    const rows = g.cells.flat().map(rowOf);
    rows.sort((a, b) => (a.data.span?.first ?? n) - (b.data.span?.first ?? n));
    return {
      key: String(g.item?.id ?? `u${gi}`),
      item: g.item,
      rows,
    };
  });
  const grouped = model.groupLevel !== model.cardLevel;
  const timings = columnTimings(cols, asOf);
  return { model, axis: axis ?? null, cols, timings, undated, cardCount, conflicts, grouped, groups };
}

export function RoadmapView(props: Props) {
  const { ctx, actions } = props;
  const p = useMemo(() => plan(ctx), [ctx]);
  if (p.cardCount === 0)
    return (
      <div className="rm-root">
        <NoCards ctx={ctx} actions={actions} />
      </div>
    );
  return <Board {...props} p={p} />;
}

function RowBody({
  row,
  p,
  actions,
  conflictsOf,
  factsOf,
  wave,
}: {
  row: Row;
  p: Plan;
  actions: ViewActions;
  conflictsOf: ReadonlyMap<number, Conflict[]>;
  factsOf: (row: Row) => CardFacts;
  wave: WaveBadges;
}) {
  const { card, data: d, target, mark } = row;
  const { cols } = p;
  const n = cols.length;
  const select = (): void => actions.select(card.id);
  const open = (): void => actions.openItem(card.id);
  const mine = conflictsOf.get(card.id) ?? [];
  const pctText = `${Math.round(d.pct * 100)}%`;
  const summary = plainFacts(factsOf(row));
  return (
    <>
      <div className="rm-label">
        <button type="button" className="rm-title" title={card.title} onClick={select} onDoubleClick={open}>
          {card.title}
        </button>
        {wave(card.id)}
      </div>
      {d.span && (
        <button
          type="button"
          className="rm-bar"
          data-cat={card.state_category}
          style={
            {
              '--rm-pct': `${(d.pct * 100).toFixed(1)}%`,
              gridColumn: place(d.span.first, d.span.last),
            } as CSSProperties
          }
          data-tip="card"
          aria-label={summary}
          // Set to true on the selected card's bar (Board), outside this memoised body.
          aria-pressed={false}
          onClick={select}
          onDoubleClick={open}
        >
          <span className="rm-fill" />
          <span className="rm-marks">
            {d.blocked > 0 && (
              <span className="rm-mark rm-blocked">
                <BlockedMark />
                {String(d.blocked)}
              </span>
            )}
            {d.openDeps > 0 && <span className="rm-mark rm-dep">{`⇄ ${d.openDeps}`}</span>}
            {mine.length > 0 && <ConflictMark n={mine.length} soft={mine.every((c) => c.kind === 'unplanned')} />}
            <span className="rm-pct">{pctText}</span>
          </span>
        </button>
      )}
      {d.openUnplanned > 0 && (
        <button
          type="button"
          className="rm-hatch"
          style={{ gridColumn: place(n - 1, n - 1) }}
          data-tip="card"
          aria-label={d.span ? `${card.title}: ${plural(d.openUnplanned, 'open item')} without an iteration` : summary}
          onClick={select}
          onDoubleClick={open}
        >
          {String(d.openUnplanned)}
        </button>
      )}
      {target && mark && (
        <span
          className={`rm-target${target.day.sprint === null ? '' : ' rm-byend'}${mark.after ? ' rm-after' : ''}${target.late ? ' rm-late' : ''}`}
          style={
            {
              gridColumn: place(mark.column, mark.column),
              '--rm-at': `${(mark.frac * 100).toFixed(1)}%`,
            } as CSSProperties
          }
          title={`Target: ${target.text}. ${target.source}${mark.after ? '. After the last sprint with dates' : ''}`}
          onClick={select}
          onDoubleClick={open}
        />
      )}
    </>
  );
}

function HeadRow({ p, ctx }: { p: Plan; ctx: ViewContext }) {
  const { axis, cols, timings } = p;
  return (
    <>
      <div className="rm-label rm-headcell">
        {ctx.profile.levels[p.model.cardLevel]?.name ?? 'Cards'}
        {axis && (
          <div
            className="rm-axisnote"
            title={`Columns show ${axis.team}'s sprints. Work from another team's sprint spans the columns its dates overlap.`}
          >
            {`${axis.team}'s sprints`}
          </div>
        )}
      </div>
      {cols.map((c, i) => {
        const dates = shortRange(c.start, c.finish);
        return (
          <div key={i} className={`rm-headcell rm-${timings[i]}`} title={c.name + (dates ? ` (${dates})` : '')}>
            <div className="rm-colname">{c.name}</div>
            {dates ? <div className="rm-coldates">{dates}</div> : null}
          </div>
        );
      })}
    </>
  );
}

// Share sprint backgrounds across rows to avoid one background element per row and sprint.
function Bands({ p }: { p: Plan }) {
  return (
    <div className="rm-bands" aria-hidden="true">
      {p.timings.map((timing, i) => (
        <div key={i} className={`rm-cell rm-${timing}`} style={{ gridColumn: place(i, i) }} />
      ))}
    </div>
  );
}

function Board({ ctx, state, status, actions, visible, selected: sel, p }: Props & { p: Plan }) {
  const { cols, model, conflicts } = p;
  const n = cols.length;
  const styles = useStyles();
  const [ownShowDone, setShowDone] = useState(false);
  const showDone = showsDone(ownShowDone, status);
  const [colW, setColW] = useState(BASE_COL);
  const [allArrows, setAllArrows] = useState(allArrowsPref);
  const scrollRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const deps = useRef<Deps | null>(null);
  const rowEls = useRef(new Map<number, HTMLElement>());

  const { conflictsOf, factsOf, tipOf } = useMemo(() => {
    const byCard = new Map<number, Conflict[]>();
    for (const c of conflicts) for (const id of [c.pred, c.succ]) byCard.set(id, [...(byCard.get(id) ?? []), c]);
    const facts = ({ card, data, target }: Row): CardFacts =>
      boardFacts(card, data, byCard.get(card.id) ?? [], (id) => ctx.byId.get(id)?.title ?? '', target);
    const rows = new Map(p.groups.flatMap((g) => g.rows).map((r) => [r.card.id, r]));
    const tip: TipOf = (el) => {
      const row = rows.get(Number(el.closest<HTMLElement>('.rm-card')?.dataset['id']));
      return row ? facts(row) : null;
    };
    return { conflictsOf: byCard, factsOf: facts, tipOf: tip };
  }, [p, conflicts, ctx]);

  const bodies = useMemo(() => {
    const wave = waveBadges(model);
    const out = new Map<number, ReactNode>();
    for (const g of p.groups)
      for (const row of g.rows)
        out.set(
          row.card.id,
          <RowBody row={row} p={p} actions={actions} conflictsOf={conflictsOf} factsOf={factsOf} wave={wave} />,
        );
    return { out, head: <HeadRow p={p} ctx={ctx} />, bands: <Bands p={p} /> };
  }, [p, model, conflictsOf, factsOf, ctx, actions]);

  const groups = useMemo(() => {
    const asCard = (r: Row): GroupCard => ({ card: r.card, d: r.data });
    return p.groups.map((g) => {
      const matching = g.rows.filter((r) => visible(r.card.id));
      const flags = g.rows.map((r) => visible(r.card.id) && (showDone || !isDone(r.card)));
      const vis = g.rows.filter((_r, i) => flags[i]);
      // Progress covers every filtered card, so "Show done" does not change it.
      return { g, flags, vis: vis.length, progress: groupProgress(matching.map(asCard), vis.map(asCard)) };
    });
  }, [p.groups, visible, showDone]);
  // When Rows and Cards are the same level there are no group headers, and all cards share key
  // null (the same key as Ungrouped); a remembered fold of Ungrouped must not hide them.
  const isFolded = (g: Plan['groups'][number]): boolean => p.grouped && state.collapsed.has(groupKey(g.item));
  const shown = groups.reduce((n, x) => n + x.vis, 0);
  const shownRows = groups.flatMap(({ g, flags }) => g.rows.filter((_r, i) => flags[i]));
  const unknown = shownRows.filter((r) => r.target?.day.why).length;
  const onlyDone = shown === 0 && !showDone && p.groups.some((g) => g.rows.some((r) => visible(r.card.id)));

  const applyWidth = (w: number): void => setColW(Math.max(30, w));
  const zoomBy = useCallback(
    (f: number): void =>
      setColW((w) => Math.max(30, Math.min(BASE_COL * MAX_ZOOM, Math.max(BASE_COL * MIN_ZOOM, w * f)))),
    [],
  );

  useLayoutEffect(() => {
    const grid = gridRef.current;
    rowEls.current.clear();
    for (const r of grid?.querySelectorAll<HTMLElement>('.rm-card') ?? [])
      rowEls.current.set(Number(r.dataset['id']), r);
  }, [p.groups]);

  const headRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const head = headRef.current;
    const scroll = scrollRef.current;
    if (!head || !scroll) return;
    const measure = (): void => scroll.style.setProperty('--rm-top', `${head.offsetHeight}px`);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(head);
    return () => ro.disconnect();
  }, []);

  const selNow = useRef<number | null>(null);
  const jump = useRef<number | null>(null);
  // A group header can select an item with no card here; passing it would dim
  // every arrow, so pass only ids that have a card.
  const selectedCard = (): number | null =>
    selNow.current !== null && rowEls.current.has(selNow.current) ? selNow.current : null;
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    const grid = gridRef.current;
    const wrap = wrapRef.current;
    if (!scroll || !grid || !wrap) return;
    const d = attachDeps({
      scroll,
      grid,
      wrap,
      labelW: LABEL_W,
      edges: model.edges,
      openEdges: openEdges(model),
      links: ctx.links,
      conflicts,
      anchor: (id) => {
        const r = rowEls.current.get(id);
        if (!r || r.closest('[hidden]')) return null;
        return { bar: r.querySelector('.rm-bar'), row: r };
      },
      listed: (id) => {
        const r = rowEls.current.get(id);
        return r !== undefined && !r.hidden && r.querySelector('.rm-bar') !== null;
      },
      allArrows: allArrowsPref,
    });
    deps.current = d;
    // Made again (new data): the selected chain is drawn again.
    d.setSelected(selectedCard());
    return () => {
      d.destroy();
      deps.current = null;
    };
  }, [model, ctx.links, conflicts, actions]);

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    if (kept !== null && kept.project === ctx.projectName && Date.now() - kept.at < REFRESH_MS)
      scroll.scrollLeft = kept.left;
    else {
      const cur = p.timings.indexOf('current');
      if (cur > 0) {
        // The columns start right after the pinned label: a whole number of columns, so the first
        // visible sprint is never cut. The browser would clamp a larger scroll to a partial column.
        const max = Math.max(0, scroll.scrollWidth - scroll.clientWidth);
        scroll.scrollLeft = Math.floor(Math.min((cur - 1) * BASE_COL, max) / BASE_COL) * BASE_COL;
      }
    }
    const save = (): void => {
      kept = { left: scroll.scrollLeft, at: Date.now(), project: ctx.projectName };
    };
    save();
    scroll.addEventListener('scroll', save, { passive: true });
    const stopPan = dragToPan(scroll, scroll, {
      activeClass: 'rm-panning',
      ignore: 'button, input, label',
      threshold: 4,
      capture: 'move',
    });
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      zoomBy(e.deltaY < 0 ? 1.1 : 1 / 1.1);
    };
    scroll.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      save();
      scroll.removeEventListener('scroll', save);
      stopPan();
      scroll.removeEventListener('wheel', onWheel);
    };
  }, [p.timings, ctx.projectName, zoomBy]);

  useLayoutEffect(() => deps.current?.redraw(), [visible, showDone, colW, state.collapsed]);
  useLayoutEffect(() => {
    allArrowsPref = allArrows;
    deps.current?.setAll(allArrows);
  }, [allArrows]);
  // The selected card's bar is pressed; the bodies are kept across selections, so set here.
  useLayoutEffect(() => {
    for (const [id, r] of rowEls.current)
      r.querySelector('.rm-bar')?.setAttribute('aria-pressed', String(id === sel.id));
  }, [sel, bodies]);
  useLayoutEffect(() => {
    selNow.current = sel.id;
    deps.current?.setSelected(selectedCard());
  }, [sel]);
  const foldedGroupOf = (id: number): GroupKey | undefined => {
    const r = rowEls.current.get(id);
    if (!r || r.hidden) return undefined;
    const g = p.groups.find((x) => x.rows.some((row) => row.card.id === id));
    return g && isFolded(g) ? groupKey(g.item) : undefined;
  };
  const onFold = useFold({
    selected: sel,
    ready: true,
    foldedGroupOf,
    show: (id) => {
      const r = rowEls.current.get(id);
      if (jump.current === id) deps.current?.reveal(id);
      else if (r && !r.hidden) r.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      jump.current = null;
    },
    actions,
  });
  const nextConflict = (): void => {
    const c = deps.current?.next();
    if (!c) return;
    // Open the predecessor's group too, otherwise the arrow explaining the conflict has no start
    // anchor and is not drawn.
    const waiting = foldedGroupOf(c.pred);
    if (waiting !== undefined) actions.setGroupsOpen([waiting], true);
    jump.current = c.succ;
    actions.select(c.succ);
  };

  const onOver = (e: { target: EventTarget }): void => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.rm-card');
    deps.current?.hover(row ? Number(row.dataset['id']) : null);
  };
  const onLeave = (): void => deps.current?.hover(null);

  return (
    <div className="rm-root">
      <Toolbar
        className="rm-toolbar"
        size="small"
        aria-label="Roadmap"
        checkedValues={{ show: allArrows ? ['arrows'] : [] }}
        onCheckedValueChange={(_, d) => setAllArrows(d.checkedItems.includes('arrows'))}
      >
        <Checkbox
          label="Show done"
          checked={showDone}
          disabled={status === 'done'}
          title={status === 'done' ? DONE_BY_FILTER : undefined}
          onChange={(_, d) => setShowDone(d.checked === true)}
        />
        <Caption1 className="rm-count">{`${shown} of ${p.cardCount}`}</Caption1>
        {model.edges.length > 0 && (
          <Tooltip
            relationship="description"
            content={`Show all dependency arrows. When off, only the hovered or selected bar's chain is shown. ${SATISFIED_NOTE}`}
          >
            <ToolbarToggleButton name="show" value="arrows" appearance="subtle" icon={<FlowRegular />}>
              All arrows
            </ToolbarToggleButton>
          </Tooltip>
        )}
        {conflicts.length > 0 && (
          <Tooltip relationship="description" content="Jump to the first planning conflict; select again for the next">
            <ToolbarButton className={styles.conflicts} icon={<WarningRegular />} onClick={nextConflict}>
              {plural(conflicts.length, 'planning conflict')}
            </ToolbarButton>
          </Tooltip>
        )}
        {!p.undated && <TargetLegend after={shownRows.some((r) => r.mark?.after)} />}
        <UnknownTargets n={unknown} />
        {p.grouped && (
          <FoldButtons keys={p.groups.map((g) => groupKey(g.item))} collapsed={state.collapsed} actions={actions} />
        )}
        {p.undated && <UndatedNote planned={p.cols.length > 1} />}
        <ToolbarGroup className="rm-zoom" role="group" aria-label="Zoom">
          <Tooltip relationship="label" content="Zoom out">
            <ToolbarButton appearance="subtle" icon={<ZoomOutRegular />} onClick={() => zoomBy(1 / 1.25)} />
          </Tooltip>
          <Tooltip relationship="description" content="Fit all sprints to the width">
            <ToolbarButton
              appearance="subtle"
              icon={<ScaleFitRegular />}
              onClick={() => applyWidth(((scrollRef.current?.clientWidth ?? 0) - LABEL_W - 2) / n)}
            >
              Fit
            </ToolbarButton>
          </Tooltip>
          <Tooltip relationship="label" content="Zoom in">
            <ToolbarButton appearance="subtle" icon={<ZoomInRegular />} onClick={() => zoomBy(1.25)} />
          </Tooltip>
        </ToolbarGroup>
      </Toolbar>
      <NoMatch actions={actions} hidden={shown > 0 || onlyDone} />
      <EmptyState
        text="All matching cards are done."
        action={{ label: 'Show done', run: () => setShowDone(true) }}
        hidden={!onlyDone}
      />
      <div
        className={`rm-scroll${p.grouped ? ' rm-grouped' : ''}`}
        tabIndex={0}
        role="region"
        aria-label="Roadmap"
        ref={scrollRef}
      >
        <div
          className="rm-grid"
          ref={gridRef}
          style={{ '--rm-n': String(n), '--rm-label': `${LABEL_W}px`, '--rm-col': `${colW}px` } as CSSProperties}
          onMouseOver={onOver}
          onMouseLeave={onLeave}
          onFocus={onOver}
          onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && onLeave()}
        >
          {bodies.bands}
          <div className="rm-row rm-headrow" ref={headRef}>
            {bodies.head}
          </div>
          {groups.map(({ g, flags, vis, progress }) => (
            <div
              key={g.key}
              role={p.grouped ? 'group' : undefined}
              aria-label={p.grouped ? (g.item?.title ?? 'Ungrouped') : undefined}
              hidden={vis === 0}
            >
              {p.grouped && (
                <GroupHead item={g.item} progress={progress} folded={isFolded(g)} onFold={onFold} actions={actions} />
              )}
              <div hidden={isFolded(g)}>
                {g.rows.map((r, i) => (
                  <div
                    key={r.card.id}
                    className={`rm-row rm-card${r.card.id === sel.id ? ' rm-selected' : ''}`}
                    data-id={String(r.card.id)}
                    hidden={!flags[i]}
                  >
                    {bodies.out.get(r.card.id)}
                  </div>
                ))}
              </div>
            </div>
          ))}
          <div className="rm-dep-wrap" ref={wrapRef} />
        </div>
      </div>
      <BoardTip board={scrollRef} profile={ctx.profile} tipOf={tipOf} />
    </div>
  );
}
