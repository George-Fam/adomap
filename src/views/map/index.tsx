import { Fragment, type ComponentChild } from 'preact';
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ContentView, MapViewState, ViewActions, ViewContext } from '../contract';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { Profile } from '../../api/generated/Profile';
import { withoutIdleColumns, type MapModel } from '../../domain/mapModel';
import { defaultTeamAxis } from '../../domain/teamAxis';
import '../../styles/map.css';
import { arrowPath, dependencyChain, hexColor, type Box, type Edge } from '../shared/helpers';
import { shortRange, waveLabel } from '../shared/format';
import { noCardsState, NoMatch } from '../shared/emptyState';
import { SVG_NS, arrowMarker, highlightChain, type Arrow } from '../shared/graph';
import { Frozen, Imperative, mountContent, StateChip, useViewHandle, type ViewHandle } from '../shared/preact';

interface Props {
  ctx: ViewContext;
  state: MapViewState;
  actions: ViewActions;
  handle: ViewHandle;
}

/** The Map's handle: the filter and selection, and `refresh` after `state.collapsed` changed. */
interface MapHandle extends ViewHandle {
  refresh?: () => void;
}

/** The Map as a `ContentView`, plus `refresh`: rows collapsed or expanded, drawn in place. */
export interface MapContentView extends ContentView {
  refresh(): void;
}

export function renderMap(
  container: HTMLElement,
  ctx: ViewContext,
  state: MapViewState,
  actions: ViewActions,
): MapContentView {
  let mapHandle: MapHandle = {};
  const cv = mountContent(container, (handle) => {
    mapHandle = handle;
    return <MapView ctx={ctx} state={state} actions={actions} handle={handle} />;
  });
  return { ...cv, refresh: () => mapHandle.refresh?.() };
}

function MapView(props: Props) {
  const { ctx, actions } = props;
  // The whole project: the default team's sprints; a card of another team's sprint sits in the
  // first one its dates overlap.
  const { axis, m } = useMemo(() => {
    const a = defaultTeamAxis(ctx.model, ctx.forecastTeams);
    return { axis: a, m: withoutIdleColumns(a?.model ?? ctx.model) };
  }, [ctx]);
  const total = m.groups.reduce((n, g) => n + g.cells.reduce((k, c) => k + c.length, 0), 0);
  if (total === 0)
    return <Imperative class="map-root" deps={[ctx]} build={(host) => host.append(noCardsState(ctx, actions))} />;
  return <Board {...props} m={m} axisTeam={axis?.team ?? null} />;
}

/** A card's content: id and wave badge, title, state, assignee and points. */
function CardBody({
  it,
  m,
  cycleIds,
  profile,
}: {
  it: WorkItem;
  m: MapModel;
  cycleIds: Set<number>;
  profile: Profile;
}) {
  let badge: ComponentChild = null;
  if (m.waves) {
    const w = m.waves.get(it.id);
    if (cycleIds.has(it.id))
      badge = (
        <span class="chip map-badge cycle" title="Part of a dependency cycle">
          Cycle
        </span>
      );
    else if (w === undefined)
      badge = (
        <span class="chip map-badge behind" title="Depends on a dependency cycle; no wave">
          After cycle
        </span>
      );
    else
      badge = (
        <span class="chip map-badge wave" title={`Wave ${w + 1}`}>
          {waveLabel({ wave: w, inCycle: false })}
        </span>
      );
  }
  return (
    <>
      <div class="map-card-top">
        <span class="map-id">{`#${it.id}`}</span>
        {badge}
      </div>
      <div class="map-card-title">{it.title}</div>
      <div class="map-card-foot">
        <StateChip item={it} profile={profile} base="chip map-state" />
        {it.assignee ? <span class="map-assignee">{it.assignee}</span> : null}
        {it.points !== null && <span class="map-points">{`${it.points} pt`}</span>}
      </div>
    </>
  );
}

function Board({ ctx, state, actions, handle, m, axisTeam }: Props & { m: MapModel; axisTeam: string | null }) {
  const { profile } = ctx;
  const { visible, sel } = useViewHandle(handle);
  /** Bumped by `refresh`: the rows collapsed or expanded, the cards and arrows are taken again. */
  const [rowsVer, setRowsVer] = useState(0);
  (handle as MapHandle).refresh = () => setRowsVer((n) => n + 1);
  const scrollRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  /** The arrows' drawing and chain highlight, set up once the cards are in the document. */
  const arrows = useRef<{ draw(): void; chain(id: number | null): void } | null>(null);
  const hovered = useRef<number | null>(null);
  const edges: readonly Edge[] = m.edges;

  // The cards' static parts, kept across renders: a filter or a selection only touches the card buttons.
  const cards = useMemo(() => {
    const typeColor = new Map(profile.types.map((t) => [t.name, hexColor(t.color)]));
    const cycleIds = new Set(m.cycles.flat());
    const out = new Map<number, { cls: string; accent: string | null; body: ComponentChild }>();
    for (const g of m.groups)
      for (const it of g.cells.flat()) {
        const accent = typeColor.get(it.item_type) ?? null;
        let cls = `map-card s-${it.state_category}${accent ? '' : ' no-type'}`;
        if (cycleIds.has(it.id)) cls += ' is-cycle';
        else if (m.waves && !m.waves.has(it.id)) cls += ' is-behind';
        out.set(it.id, {
          cls,
          accent,
          body: (
            <Frozen>
              <CardBody it={it} m={m} cycleIds={cycleIds} profile={profile} />
            </Frozen>
          ),
        });
      }
    return out;
  }, [m]);

  useLayoutEffect(() => {
    const grid = gridRef.current;
    const scroll = scrollRef.current;
    if (!grid || !scroll) return;
    const cardEls = new Map<number, HTMLElement>();
    for (const c of grid.querySelectorAll<HTMLElement>('.map-card')) cardEls.set(Number(c.dataset['id']), c);
    // Arrow overlay
    const svg = svgRef.current;
    const paths: Arrow[] = [];
    if (svg) {
      const defs = document.createElementNS(SVG_NS, 'defs');
      defs.append(arrowMarker('map-arrowhead', 'map-arrowtip'));
      svg.append(defs);
      for (const edge of edges) {
        if (!cardEls.has(edge[0]) || !cardEls.has(edge[1])) continue;
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('class', 'map-arrow');
        path.setAttribute('marker-end', 'url(#map-arrowhead)');
        svg.append(path);
        paths.push({ path, edge });
      }
    }
    // offsetLeft/Top are relative to the nearest positioned ancestor: the cell. Walk up to the grid.
    const boxInGrid = (card: HTMLElement): Box => {
      const b = { left: card.offsetLeft, top: card.offsetTop, width: card.offsetWidth, height: card.offsetHeight };
      let p = card.offsetParent as HTMLElement | null;
      while (p && p !== grid) {
        b.left += p.offsetLeft;
        b.top += p.offsetTop;
        p = p.offsetParent as HTMLElement | null;
      }
      return b;
    };
    const draw = (): void => {
      if (!svg) return;
      svg.setAttribute('width', String(grid.scrollWidth));
      svg.setAttribute('height', String(grid.scrollHeight));
      for (const { path, edge } of paths) {
        const a = cardEls.get(edge[0]);
        const b = cardEls.get(edge[1]);
        if (!a || !b || a.offsetParent === null || b.offsetParent === null) {
          path.setAttribute('d', '');
          continue;
        }
        path.setAttribute('d', arrowPath(boxInGrid(a), boxInGrid(b)));
      }
    };
    const chain = (id: number | null): void => {
      const c = id === null || edges.length === 0 ? null : dependencyChain(id, edges);
      highlightChain(grid, cardEls, paths, c, 'in-chain');
    };
    arrows.current = { draw, chain };

    let frame = 0;
    const schedule = (): void => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        draw();
      });
    };
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    ro?.observe(grid);
    ro?.observe(scroll);
    scroll.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      ro?.disconnect();
      scroll.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      if (frame) cancelAnimationFrame(frame);
      svg?.replaceChildren();
      arrows.current = null;
    };
  }, [m, rowsVer]);

  useLayoutEffect(() => arrows.current?.draw(), [visible]);
  // A render may rewrite a card's class: put the hovered chain back.
  useLayoutEffect(() => arrows.current?.chain(hovered.current));
  useLayoutEffect(() => {
    const card = sel.id === null ? null : gridRef.current?.querySelector<HTMLElement>(`.map-card[data-id="${sel.id}"]`);
    if (card && card.offsetParent !== null) card.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [sel]);

  const hover = (id: number | null): void => {
    hovered.current = id;
    arrows.current?.chain(id);
  };
  const idOf = (t: EventTarget | null): number | null => {
    const card = t instanceof HTMLElement ? t.closest<HTMLElement>('.map-card') : null;
    return card ? Number(card.dataset['id']) : null;
  };

  // Cards of collapsed rows are not drawn: they do not count.
  let shown = 0;
  for (const g of m.groups)
    if (!state.collapsed.has(g.item ? g.item.id : null))
      for (const it of g.cells.flat()) if (visible(it.id)) shown += 1;

  return (
    <div class="map-root">
      {!m.columns.some((c) => c.path !== null) && (
        <p class="map-note">The project has no iterations; every card is in the Unplanned column.</p>
      )}
      {axisTeam !== null && (
        <p class="map-note">
          {`The columns are ${axisTeam}'s sprints. A card in another team's sprint sits in the first of them its dates overlap.`}
        </p>
      )}
      <NoMatch actions={actions} hidden={shown > 0} />
      <div class="map-scroll" tabIndex={0} aria-label="Planning map" ref={scrollRef}>
        <div
          class="map-grid"
          style={{ '--map-n': String(m.columns.length) }}
          ref={gridRef}
          onMouseOver={(e) => hover(idOf(e.target))}
          onMouseLeave={() => hover(null)}
          onFocusIn={(e) => hover(idOf(e.target))}
          onFocusOut={() => hover(null)}
        >
          <div class="map-corner map-head" />
          {m.columns.map((c, i) => {
            const dates = shortRange(c.start, c.finish);
            return (
              <div key={i} class="map-colhead map-head">
                <div class="map-colname">{c.name}</div>
                {dates ? <div class="map-dates">{dates}</div> : null}
              </div>
            );
          })}
          {m.groups.map((g, gi) => {
            const key = g.item ? g.item.id : null;
            const isCollapsed = state.collapsed.has(key);
            const count = g.cells.reduce((n, c) => n + c.length, 0);
            return (
              <Fragment key={key ?? `u${gi}`}>
                <div class={`map-rowhead${isCollapsed ? ' is-collapsed' : ''}`}>
                  <button
                    type="button"
                    class="map-rowtoggle"
                    aria-expanded={!isCollapsed}
                    onClick={() => actions.toggleGroup(key)}
                  >
                    <span class="map-chevron">{isCollapsed ? '▸' : '▾'}</span>
                    <span class="map-rowtitle">{g.item ? g.item.title : 'Ungrouped'}</span>
                  </button>
                  {isCollapsed && <span class="map-rowcount">{`(${count} cards)`}</span>}
                  {g.item && (
                    <div class="map-rowmeta">
                      <StateChip item={g.item} profile={profile} base="chip map-state" />
                      <span class="map-id">{` #${g.item.id}`}</span>
                    </div>
                  )}
                </div>
                {g.cells.map((cell, ci) => (
                  <div key={ci} class={isCollapsed ? 'map-cell is-collapsed' : 'map-cell'}>
                    {!isCollapsed &&
                      cell.map((it) => {
                        const c = cards.get(it.id);
                        const selected = it.id === sel.id;
                        return (
                          <button
                            key={it.id}
                            type="button"
                            class={`${c?.cls ?? 'map-card'}${selected ? ' is-selected' : ''}`}
                            data-id={String(it.id)}
                            style={c?.accent ? { '--type-color': c.accent } : undefined}
                            hidden={!visible(it.id)}
                            aria-pressed={selected}
                            onClick={() => actions.select(it.id)}
                            onDblClick={() => actions.openItem(it.id)}
                          >
                            {c?.body}
                          </button>
                        );
                      })}
                  </div>
                ))}
              </Fragment>
            );
          })}
          {edges.length > 0 && <svg class="map-arrows" aria-hidden="true" ref={svgRef} />}
        </div>
      </div>
    </div>
  );
}
