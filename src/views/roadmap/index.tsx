import { Fragment, type ComponentChild } from 'preact';
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { WorkItem } from '../../api/generated/WorkItem';
import { withoutIdleColumns, type MapColumn, type MapModel } from '../../domain/mapModel';
import { findConflicts, timeConflict, type Conflict, type TimeSpan } from '../../domain/roadmapConflicts';
import { defaultTeamAxis, type TeamAxis } from '../../domain/teamAxis';
import { childrenIndex, isDone } from '../../domain/workspace';
import type { ContentView, ViewActions, ViewContext } from '../contract';
import '../../styles/roadmap.css';
import { cardTimeSpan, columnTiming, computeCard, type RoadmapCard } from './model';
import { attachDeps, ConflictMark, conflictText, type Deps } from './deps';
import { plural, shortDate, shortRange } from '../shared/format';
import { dragToPan } from '../shared/pan';
import { Empty, noCardsState, NoMatch } from '../shared/emptyState';
import { Frozen, Imperative, mountContent, useViewHandle, type ViewHandle } from '../shared/preact';
import { renderLanes } from './lanesView';
import { BlockedMark } from './marks';

const BASE_COL = 150;
const LABEL_W = 260;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2;
/** A re-render this soon after the last one is a data refresh: keep the user's scroll. */
const REFRESH_MS = 1500;
let kept: { left: number; at: number } | null = null;
/** "All arrows" is kept while the app runs, as in the Waves. */
let allArrowsPref = false;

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

export function renderRoadmap(container: HTMLElement, ctx: ViewContext, actions: ViewActions): ContentView {
  // Several teams fetched: one lane per team (#153).
  if (ctx.lanes) return renderLanes(container, ctx, actions, ctx.lanes);
  return mountContent(container, (handle) => <Roadmap ctx={ctx} actions={actions} handle={handle} />);
}

function Roadmap({ ctx, actions, handle }: { ctx: ViewContext; actions: ViewActions; handle: ViewHandle }) {
  const p = useMemo(() => plan(ctx), [ctx]);
  if (p.cardCount === 0)
    return <Imperative class="rm-root" deps={[ctx]} build={(host) => host.append(noCardsState(ctx, actions))} />;
  if (p.cols.every((c) => !c.start && !c.finish))
    return (
      <div class="rm-root">
        <Empty text="No sprint has dates, so there is no timeline. Set start and finish dates on the iterations." />
      </div>
    );
  return <Board ctx={ctx} actions={actions} handle={handle} p={p} />;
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
      <div class="rm-label">
        <button type="button" class="rm-title" title={card.title} onClick={select}>
          {card.title}
        </button>
      </div>
      {/* Each background cell sits in its own column: auto-placed cells would skip the columns a bar
          occupies and spill into extra columns past the last sprint. */}
      {cols.map((_c, i) => (
        <div
          key={i}
          class={`rm-cell rm-${columnTiming(cols, i, ctx.asOf)}${i === n - 1 ? ' rm-last' : ''}`}
          style={{ gridColumn: place(i, i) }}
        />
      ))}
      {d.span && (
        <button
          type="button"
          class="rm-bar"
          data-cat={card.state_category}
          style={{ '--rm-pct': `${(d.pct * 100).toFixed(1)}%`, gridColumn: place(d.span.first, d.span.last) }}
          title={summary}
          aria-label={summary}
          onClick={select}
        >
          <span class="rm-fill" />
          <span class="rm-marks">
            {d.blocked > 0 && (
              <span class="rm-mark rm-blocked">
                <BlockedMark />
                {String(d.blocked)}
              </span>
            )}
            {d.openDeps > 0 && <span class="rm-mark rm-dep">{`⇄ ${d.openDeps}`}</span>}
            {mine.length > 0 && <ConflictMark n={mine.length} soft={mine.every((c) => c.kind === 'unplanned')} />}
            <span class="rm-pct">{pctText}</span>
          </span>
        </button>
      )}
      {d.openUnplanned > 0 && (
        <button
          type="button"
          class="rm-hatch"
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
          class={`rm-target${d.target.late ? ' rm-late' : ''}`}
          style={{
            gridColumn: place(d.target.column, d.target.column),
            '--rm-at': `${(Math.min(1, Math.max(0, d.target.frac)) * 100).toFixed(1)}%`,
          }}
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
    <div class="rm-row rm-headrow">
      {/* The label column lists the cards: named by their level, from the profile. */}
      <div class="rm-label rm-headcell">
        {ctx.profile.levels[p.model.cardLevel]?.name ?? 'Cards'}
        {axis && (
          <div
            class="rm-axisnote"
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
            class={`rm-headcell rm-${columnTiming(cols, i, ctx.asOf)}`}
            title={c.name + (dates ? ` (${dates})` : '')}
          >
            <div class="rm-colname">{c.name}</div>
            {dates ? <div class="rm-coldates">{dates}</div> : null}
          </div>
        );
      })}
    </div>
  );
}

function Board({ ctx, actions, handle, p }: { ctx: ViewContext; actions: ViewActions; handle: ViewHandle; p: Plan }) {
  const { cols, model, conflicts } = p;
  const n = cols.length;
  const { visible, sel } = useViewHandle(handle);
  const [showDone, setShowDone] = useState(false);
  const [colW, setColW] = useState(BASE_COL);
  const [allArrows, setAllArrows] = useState(allArrowsPref);
  const scrollRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const deps = useRef<Deps | null>(null);
  /** Row elements by card id, filled once the rows are in the document (they stay, hidden or not). */
  const rowEls = useRef(new Map<number, HTMLElement>()).current;

  // The rows' static parts, kept across renders: a filter or a selection only touches the row elements.
  const bodies = useMemo(() => {
    const conflictsOf = new Map<number, Conflict[]>();
    for (const c of conflicts)
      for (const id of [c.pred, c.succ]) conflictsOf.set(id, [...(conflictsOf.get(id) ?? []), c]);
    const out = new Map<number, ComponentChild>();
    for (const g of p.groups)
      for (const row of g.rows)
        out.set(
          row.card.id,
          <Frozen>
            <RowBody row={row} p={p} ctx={ctx} actions={actions} conflictsOf={conflictsOf} />
          </Frozen>,
        );
    return { out, head: <HeadRow p={p} ctx={ctx} /> };
  }, [p]);

  const isShown = (r: Row): boolean => visible(r.card.id) && (showDone || !isDone(r.card));
  let shown = 0;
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
    shown += vis;
    return { g, flags, vis, progress: `${plural(vis, 'card')} · ${Math.round(pct * 100)}%` };
  });
  const onlyDone = shown === 0 && !showDone && p.groups.some((g) => g.rows.some((r) => visible(r.card.id)));

  const applyWidth = (w: number): void => setColW(Math.max(30, w));
  const zoomBy = (f: number): void =>
    setColW((w) => Math.max(30, Math.min(BASE_COL * MAX_ZOOM, Math.max(BASE_COL * MIN_ZOOM, w * f))));

  // The dependency lines: drawn by hand over the grid, from the rows' measured positions.
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    const grid = gridRef.current;
    const wrap = wrapRef.current;
    if (!scroll || !grid || !wrap) return;
    rowEls.clear();
    for (const r of grid.querySelectorAll<HTMLElement>('.rm-card')) rowEls.set(Number(r.dataset['id']), r);
    const d = attachDeps({
      scroll,
      grid,
      wrap,
      labelW: LABEL_W,
      edges: model.edges,
      links: ctx.links,
      conflicts,
      anchor: (id) => {
        const r = rowEls.get(id);
        if (!r || r.hidden) return null;
        return { bar: r.querySelector('.rm-bar'), row: r };
      },
      select: (id) => actions.select(id),
      allArrows: allArrowsPref,
    });
    deps.current = d;
    return () => {
      d.destroy();
      deps.current = null;
    };
  }, [p]);

  // Open with the current sprint near the left and one past column before it. A refresh keeps the
  // scroll the user left. Drag to pan, ctrl+wheel to zoom.
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    if (kept !== null && Date.now() - kept.at < REFRESH_MS) scroll.scrollLeft = kept.left;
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
      kept = { left: scroll.scrollLeft, at: Date.now() };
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
  }, [p]);

  // The lines follow what is shown and the column width.
  useLayoutEffect(() => deps.current?.redraw(), [visible, showDone, colW]);
  useLayoutEffect(() => {
    allArrowsPref = allArrows;
    deps.current?.setAll(allArrows);
  }, [allArrows]);
  useLayoutEffect(() => {
    deps.current?.setSelected(sel.id);
    const r = sel.id === null ? undefined : rowEls.get(sel.id);
    if (r && !r.hidden) r.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [sel]);

  // Hover or keyboard focus on a card shows its chain, like a selection.
  const onOver = (e: Event): void => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.rm-card');
    deps.current?.hover(row ? Number(row.dataset['id']) : null);
  };
  const onLeave = (): void => deps.current?.hover(null);

  return (
    <div class="rm-root">
      <div class="rm-toolbar">
        <label class="rm-check">
          <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.currentTarget.checked)} />
          {' Show done'}
        </label>
        <span class="rm-count">{`${shown} of ${p.cardCount}`}</span>
        <button
          type="button"
          class="rm-btn rm-arrows"
          title="Draw every dependency. Off: only the chain of the hovered or selected bar."
          hidden={model.edges.length === 0}
          aria-pressed={allArrows}
          onClick={() => setAllArrows(!allArrows)}
        >
          All arrows
        </button>
        <button
          type="button"
          class="rm-dep-chip"
          hidden={conflicts.length === 0}
          title="Select the first planning conflict; click again for the next"
          onClick={() => deps.current?.next()}
        >
          {`⚠ ${plural(conflicts.length, 'planning conflict')}`}
        </button>
        <div class="rm-zoom">
          <button type="button" class="rm-btn" aria-label="Zoom out" onClick={() => zoomBy(1 / 1.25)}>
            −
          </button>
          <button
            type="button"
            class="rm-btn"
            aria-label="Fit all sprints to the width"
            onClick={() => applyWidth(((scrollRef.current?.clientWidth ?? 0) - LABEL_W - 2) / n)}
          >
            Fit
          </button>
          <button type="button" class="rm-btn" aria-label="Zoom in" onClick={() => zoomBy(1.25)}>
            +
          </button>
        </div>
      </div>
      <NoMatch actions={actions} hidden={shown > 0 || onlyDone} />
      <Empty
        text="Every matching card is done."
        action={{ label: 'Show done', run: () => setShowDone(true) }}
        hidden={!onlyDone}
      />
      <div class="rm-scroll" tabIndex={0} aria-label="Roadmap" ref={scrollRef}>
        <div
          class="rm-grid"
          ref={gridRef}
          style={{ '--rm-n': String(n), '--rm-label': `${LABEL_W}px`, '--rm-col': `${colW}px` }}
          onMouseOver={onOver}
          onMouseLeave={onLeave}
          onFocusIn={onOver}
          onFocusOut={onLeave}
        >
          {bodies.head}
          {groups.map(({ g, flags, vis, progress }) => (
            <Fragment key={g.key}>
              <div class="rm-grouprow" hidden={vis === 0}>
                <div class="rm-groupin">
                  <span class="rm-grouptitle" title={g.title}>
                    {g.title}
                  </span>
                  {g.id !== null && <span class="rm-id">{`#${g.id}`}</span>}
                  <span class="rm-groupprogress">{progress}</span>
                </div>
              </div>
              {g.rows.map((r, i) => (
                <div
                  key={r.card.id}
                  class={`rm-row rm-card${r.card.id === sel.id ? ' rm-selected' : ''}`}
                  data-id={String(r.card.id)}
                  hidden={!flags[i]}
                >
                  {bodies.out.get(r.card.id)}
                </div>
              ))}
            </Fragment>
          ))}
          <div class="rm-dep-wrap" ref={wrapRef} />
        </div>
      </div>
    </div>
  );
}
