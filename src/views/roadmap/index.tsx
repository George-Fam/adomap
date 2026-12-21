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
import {
  Fragment,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import type { WorkItem } from '../../api/generated/WorkItem';
import { withoutIdleColumns, type MapColumn, type MapModel } from '../../domain/mapModel';
import { findConflicts, timeConflict, type Conflict, type TimeSpan } from '../../domain/roadmapConflicts';
import { defaultTeamAxis, type TeamAxis } from '../../domain/teamAxis';
import { childrenIndex, isDone } from '../../domain/workspace';
import type { ContentViewProps, ViewActions, ViewContext } from '../contract';
import '../../styles/roadmap.css';
import { cardTimeSpan, columnTiming, computeCard, type RoadmapCard } from './model';
import { attachDeps, ConflictMark, conflictText, type Deps } from './deps';
import { plural, shortDate, shortRange } from '../shared/format';
import { dragToPan } from '../shared/pan';
import { EmptyState, NoCards, NoMatch } from '../shared/ui';
import { BlockedMark } from './marks';

const BASE_COL = 150;
const LABEL_W = 260;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2;
/** A re-render this soon after the last one is a data refresh: keep the user's scroll. */
const REFRESH_MS = 1500;
/** The last scroll, with its project: another project's is not taken. */
let kept: { left: number; at: number; project: string | undefined } | null = null;
/** "All arrows" is kept while the app runs, as in the Waves. */
let allArrowsPref = false;

/** The planning conflicts button: red, outlined, in every state (rest, hover, pressed). */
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

/** The grid placement of an element spanning columns `first` to `last`. */
const place = (first: number, last: number): string => `${first + 2} / ${last + 3}`;

/** `findConflicts` on a date axis: `timeConflict` for each edge between two shown cards. */
function timeConflicts(
  edges: ReadonlyArray<readonly [number, number]>,
  shown: ReadonlyMap<number, unknown>,
  span: (id: number) => TimeSpan | null,
  isOpen: (id: number) => boolean,
): Conflict[] {
  const out: Conflict[] = [];
  for (const [pred, succ] of edges) {
    if (!shown.has(pred) || !shown.has(succ)) continue;
    const kind = timeConflict(span(pred), span(succ), isOpen(pred));
    if (kind) out.push({ pred, succ, kind });
  }
  return out;
}

interface Row {
  card: WorkItem;
  data: RoadmapCard;
}

/** Everything derived from the view context: built once per render of the view. */
interface Plan {
  model: MapModel;
  axis: TeamAxis | null;
  cols: readonly MapColumn[];
  cardCount: number;
  conflicts: Conflict[];
  /** A card's sprint span (null when unplanned or not a card). */
  spanOf: (id: number) => { first: number; last: number } | null;
  groups: Array<{ key: string; title: string; id: number | null; rows: Row[] }>;
}

function plan(ctx: ViewContext): Plan {
  const { profile, asOf } = ctx;
  // The whole project: the default team's sprints, others' placed by their dates.
  const axis = defaultTeamAxis(ctx.model, ctx.forecastTeams);
  const model = withoutIdleColumns(axis?.model ?? ctx.model);
  const placeOf = axis?.placeOn(model.columns);
  const cols = model.columns;
  const n = cols.length;
  const cardCount = model.groups.reduce((k, g) => k + g.cells.reduce((m, c) => m + c.length, 0), 0);
  const kids = childrenIndex(ctx.byId.values());
  // Every card is computed first: the planning conflicts must be known before the bars are built.
  const dataById = new Map<number, RoadmapCard>();
  for (const g of model.groups)
    for (const c of g.cells.flat()) dataById.set(c.id, computeCard(c, kids, cols, profile, asOf, placeOf));
  const isOpen = (id: number): boolean => {
    const it = ctx.byId.get(id);
    return !!it && !isDone(it);
  };
  // On the default team's axis, another team's sprint can share a column without overlapping in
  // time: the conflicts are judged by the sprints' dates, as between team lanes.
  const conflicts: Conflict[] = axis
    ? timeConflicts(
        model.edges,
        dataById,
        (id) => {
          const it = ctx.byId.get(id);
          return it ? cardTimeSpan(it, kids, axis.timeOf) : null;
        },
        isOpen,
      )
    : findConflicts(model.edges, new Map([...dataById].map(([id, d]) => [id, d.span])), isOpen);
  const groups = model.groups.map((g, gi) => {
    const rows = g.cells.flat().map((card) => ({ card, data: dataById.get(card.id) as RoadmapCard }));
    rows.sort((a, b) => (a.data.span?.first ?? n) - (b.data.span?.first ?? n));
    return {
      key: String(g.item?.id ?? `u${gi}`),
      title: g.item ? g.item.title : 'Ungrouped',
      id: g.item?.id ?? null,
      rows,
    };
  });
  const spanOf = (id: number): { first: number; last: number } | null => dataById.get(id)?.span ?? null;
  return { model, axis: axis ?? null, cols, cardCount, conflicts, spanOf, groups };
}

/** The Roadmap of one team or the whole project; the team lanes are `LanesView`. */
export function RoadmapView(props: ContentViewProps) {
  const { ctx, actions } = props;
  const p = useMemo(() => plan(ctx), [ctx]);
  if (p.cardCount === 0)
    return (
      <div className="rm-root">
        <NoCards ctx={ctx} actions={actions} />
      </div>
    );
  if (p.cols.every((c) => !c.start && !c.finish))
    return (
      <div className="rm-root">
        <EmptyState text="No sprint has dates, so there is no timeline. Set start and finish dates on the iterations." />
      </div>
    );
  return <Board {...props} p={p} />;
}

/** The static part of a card's row: label, background cells, bar, unplanned hatch and target tick. */
function RowBody({
  row: { card, data: d },
  p,
  ctx,
  actions,
  conflictsOf,
}: {
  row: Row;
  p: Plan;
  ctx: ViewContext;
  actions: ViewActions;
  conflictsOf: ReadonlyMap<number, Conflict[]>;
}) {
  const { cols } = p;
  const n = cols.length;
  const select = (): void => actions.select(card.id);
  const mine = conflictsOf.get(card.id) ?? [];
  const pctText = `${Math.round(d.pct * 100)}%`;
  const ttl = (id: number): string => `#${id} ${ctx.byId.get(id)?.title ?? ''}`.trim();
  const summary =
    `${card.title} (#${card.id}), ${card.state}, ${pctText} done` +
    (d.blocked > 0 ? `, ${d.blocked} blocked` : '') +
    (d.openDeps > 0 ? `, ${d.openDeps} open external dependencies` : '') +
    mine.map((c) => `. Planning conflict: ${conflictText(c, cols, p.spanOf, ttl)}`).join('');
  const unplannedText = `${plural(d.openUnplanned, 'open item')} without an iteration`;
  return (
    <>
      <div className="rm-label">
        <button type="button" className="rm-title" title={card.title} onClick={select}>
          {card.title}
        </button>
      </div>
      {/* Each background cell sits in its own column: auto-placed cells would skip the columns a bar
          occupies and spill into extra columns past the last sprint. */}
      {cols.map((_c, i) => (
        <div
          key={i}
          className={`rm-cell rm-${columnTiming(cols, i, ctx.asOf)}${i === n - 1 ? ' rm-last' : ''}`}
          style={{ gridColumn: place(i, i) }}
        />
      ))}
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
          title={summary}
          aria-label={summary}
          // Set to true on the selected card's bar (Board), outside this memoised body.
          aria-pressed={false}
          onClick={select}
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
          title={unplannedText}
          aria-label={`${card.title}: ${unplannedText}`}
          onClick={select}
        >
          {String(d.openUnplanned)}
        </button>
      )}
      {d.target && (
        <span
          className={`rm-target${d.target.late ? ' rm-late' : ''}`}
          style={
            {
              gridColumn: place(d.target.column, d.target.column),
              '--rm-at': `${(Math.min(1, Math.max(0, d.target.frac)) * 100).toFixed(1)}%`,
            } as CSSProperties
          }
          title={`Target ${shortDate(card.target)}${d.target.late ? ' (late)' : ''}`}
        />
      )}
    </>
  );
}

/** The header row: the label column's name and one cell per sprint. */
function HeadRow({ p, ctx }: { p: Plan; ctx: ViewContext }) {
  const { axis, cols } = p;
  return (
    <div className="rm-row rm-headrow">
      {/* The label column lists the cards: named by their level, from the profile. */}
      <div className="rm-label rm-headcell">
        {ctx.profile.levels[p.model.cardLevel]?.name ?? 'Cards'}
        {axis && (
          <div
            className="rm-axisnote"
            title={`The columns are ${axis.team}'s sprints. Work in another team's sprint spans the columns its dates overlap.`}
          >
            {`${axis.team}'s sprints`}
          </div>
        )}
      </div>
      {cols.map((c, i) => {
        const dates = shortRange(c.start, c.finish);
        return (
          <div
            key={i}
            className={`rm-headcell rm-${columnTiming(cols, i, ctx.asOf)}`}
            title={c.name + (dates ? ` (${dates})` : '')}
          >
            <div className="rm-colname">{c.name}</div>
            {dates ? <div className="rm-coldates">{dates}</div> : null}
          </div>
        );
      })}
    </div>
  );
}

function Board({ ctx, actions, visible, selected: sel, p }: ContentViewProps & { p: Plan }) {
  const { cols, model, conflicts } = p;
  const n = cols.length;
  const styles = useStyles();
  const [showDone, setShowDone] = useState(false);
  const [colW, setColW] = useState(BASE_COL);
  const [allArrows, setAllArrows] = useState(allArrowsPref);
  const scrollRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const deps = useRef<Deps | null>(null);
  /** Row elements by card id, filled once the rows are in the document (they stay, hidden or not). */
  const rowEls = useRef(new Map<number, HTMLElement>());

  // The rows' static parts, kept across renders: a filter or a selection only touches the row elements.
  const bodies = useMemo(() => {
    const conflictsOf = new Map<number, Conflict[]>();
    for (const c of conflicts)
      for (const id of [c.pred, c.succ]) conflictsOf.set(id, [...(conflictsOf.get(id) ?? []), c]);
    const out = new Map<number, ReactNode>();
    for (const g of p.groups)
      for (const row of g.rows)
        out.set(row.card.id, <RowBody row={row} p={p} ctx={ctx} actions={actions} conflictsOf={conflictsOf} />);
    return { out, head: <HeadRow p={p} ctx={ctx} /> };
  }, [p, conflicts, ctx, actions]);

  const isShown = (r: Row): boolean => visible(r.card.id) && (showDone || !isDone(r.card));
  const groups = p.groups.map((g) => {
    let pts = 0;
    let donePts = 0;
    let cnt = 0;
    let dn = 0;
    let vis = 0;
    const flags = g.rows.map((r) => {
      const show = isShown(r);
      if (show) {
        vis += 1;
        pts += r.data.points;
        donePts += r.data.donePoints;
        cnt += r.data.count;
        dn += r.data.done;
      }
      return show;
    });
    const pct = pts > 0 ? donePts / pts : cnt > 0 ? dn / cnt : 0;
    return { g, flags, vis, progress: `${plural(vis, 'card')} · ${Math.round(pct * 100)}%` };
  });
  const shown = groups.reduce((n, x) => n + x.vis, 0);
  const onlyDone = shown === 0 && !showDone && p.groups.some((g) => g.rows.some((r) => visible(r.card.id)));

  const applyWidth = (w: number): void => setColW(Math.max(30, w));
  const zoomBy = useCallback(
    (f: number): void =>
      setColW((w) => Math.max(30, Math.min(BASE_COL * MAX_ZOOM, Math.max(BASE_COL * MIN_ZOOM, w * f)))),
    [],
  );

  // The row elements, again whenever the rows are drawn anew.
  useLayoutEffect(() => {
    const grid = gridRef.current;
    rowEls.current.clear();
    for (const r of grid?.querySelectorAll<HTMLElement>('.rm-card') ?? [])
      rowEls.current.set(Number(r.dataset['id']), r);
  }, [p.groups]);

  /** The selection, for the lines drawn again from scratch. */
  const selNow = useRef<number | null>(null);
  // The dependency lines: drawn by hand over the grid, from the rows' measured positions.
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
      links: ctx.links,
      conflicts,
      anchor: (id) => {
        const r = rowEls.current.get(id);
        if (!r || r.hidden) return null;
        return { bar: r.querySelector('.rm-bar'), row: r };
      },
      select: (id) => actions.select(id),
      allArrows: allArrowsPref,
    });
    deps.current = d;
    // Made again (new data): the selected chain is drawn again.
    d.setSelected(selNow.current);
    return () => {
      d.destroy();
      deps.current = null;
    };
  }, [model.edges, ctx.links, conflicts, actions]);

  // Open with the current sprint near the left and one past column before it. A refresh keeps the
  // scroll the user left. Drag to pan, ctrl+wheel to zoom.
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    if (kept !== null && kept.project === ctx.projectName && Date.now() - kept.at < REFRESH_MS)
      scroll.scrollLeft = kept.left;
    else {
      const cur = cols.findIndex((_c, i) => columnTiming(cols, i, ctx.asOf) === 'current');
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
  }, [cols, ctx.asOf, ctx.projectName, zoomBy]);

  // The lines follow what is shown and the column width.
  useLayoutEffect(() => deps.current?.redraw(), [visible, showDone, colW]);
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
    deps.current?.setSelected(sel.id);
    const r = sel.id === null ? undefined : rowEls.current.get(sel.id);
    if (r && !r.hidden) r.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [sel]);

  // Hover or keyboard focus on a card shows its chain, like a selection.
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
        <Checkbox label="Show done" checked={showDone} onChange={(_, d) => setShowDone(d.checked === true)} />
        <Caption1 className="rm-count">{`${shown} of ${p.cardCount}`}</Caption1>
        {model.edges.length > 0 && (
          <Tooltip
            relationship="description"
            content="Draw every dependency. Off: only the chain of the hovered or selected bar."
          >
            <ToolbarToggleButton name="show" value="arrows" appearance="subtle" icon={<FlowRegular />}>
              All arrows
            </ToolbarToggleButton>
          </Tooltip>
        )}
        {conflicts.length > 0 && (
          <Tooltip relationship="description" content="Select the first planning conflict; click again for the next">
            <ToolbarButton className={styles.conflicts} icon={<WarningRegular />} onClick={() => deps.current?.next()}>
              {plural(conflicts.length, 'planning conflict')}
            </ToolbarButton>
          </Tooltip>
        )}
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
        text="Every matching card is done."
        action={{ label: 'Show done', run: () => setShowDone(true) }}
        hidden={!onlyDone}
      />
      <div className="rm-scroll" tabIndex={0} role="region" aria-label="Roadmap" ref={scrollRef}>
        <div
          className="rm-grid"
          ref={gridRef}
          style={{ '--rm-n': String(n), '--rm-label': `${LABEL_W}px`, '--rm-col': `${colW}px` } as CSSProperties}
          onMouseOver={onOver}
          onMouseLeave={onLeave}
          onFocus={onOver}
          // Focus moving to another card inside: its own focus shows its chain.
          onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && onLeave()}
        >
          {bodies.head}
          {groups.map(({ g, flags, vis, progress }) => (
            <Fragment key={g.key}>
              <div className="rm-grouprow" hidden={vis === 0}>
                <div className="rm-groupin">
                  <span className="rm-grouptitle" title={g.title}>
                    {g.title}
                  </span>
                  {g.id !== null && <span className="rm-id">{`#${g.id}`}</span>}
                  <span className="rm-groupprogress">{progress}</span>
                </div>
              </div>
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
            </Fragment>
          ))}
          <div className="rm-dep-wrap" ref={wrapRef} />
        </div>
      </div>
    </div>
  );
}
