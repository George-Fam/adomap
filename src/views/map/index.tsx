import { Badge, type BadgeProps } from '@fluentui/react-components';
import { ChevronDownRegular, ChevronRightRegular } from '@fluentui/react-icons';
import { Fragment, useLayoutEffect, useMemo, useRef, type CSSProperties, type ReactNode } from 'react';
import type { ContentViewProps, MapViewState } from '../contract';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { Profile } from '../../api/generated/Profile';
import { placeByItems, withSpanColumns, type ItemsSpan } from '../../domain/cardSpan';
import type { MapModel } from '../../domain/mapModel';
import { defaultTeamAxis } from '../../domain/teamAxis';
import { childrenIndex } from '../../domain/workspace';
import '../../styles/map.css';
import { arrowPath, dependencyChain, hexColor, type Box, type Edge } from '../shared/helpers';
import { shortRange, waveLabel } from '../shared/format';
import { NoCards, NoMatch, StateBadge } from '../shared/ui';
import { SATISFIED_NOTE, SVG_NS, arrowMarker, highlightChain, type Arrow } from '../shared/graph';
import { uid } from '../shared/dom';

type Props = ContentViewProps & { state: MapViewState };

export function MapView(props: Props) {
  const { ctx, actions } = props;
  const { axis, m, fromItems } = useMemo(() => {
    const a = defaultTeamAxis(ctx.model, ctx.forecastTeams);
    const full = a?.model ?? ctx.model;
    const kids = childrenIndex(ctx.byId.values());
    const place = a?.placeOn(full.columns);
    const placed = placeByItems(full, kids, place);
    return { axis: a, m: withSpanColumns(placed.model, kids, place), fromItems: placed.fromItems };
  }, [ctx]);
  const total = m.groups.reduce((n, g) => n + g.cells.reduce((k, c) => k + c.length, 0), 0);
  if (total === 0)
    return (
      <div className="map-root">
        <NoCards ctx={ctx} actions={actions} />
      </div>
    );
  return <Board {...props} m={m} fromItems={fromItems} axisTeam={axis?.team ?? null} />;
}

function spanTitle({ first, last }: ItemsSpan): string {
  return first === last
    ? `This card has no sprint of its own. Its planned items are in ${first.name}.`
    : `This card has no sprint of its own. Its planned items run from ${first.name} to ${last.name}.`;
}

function CardBody({
  it,
  m,
  span,
  cycleIds,
  profile,
}: {
  it: WorkItem;
  m: MapModel;
  span: ItemsSpan | undefined;
  cycleIds: Set<number>;
  profile: Profile;
}) {
  // Native title instead of Tooltip: the badge sits inside the card button and cannot take focus.
  let badge: ReactNode = null;
  if (m.waves) {
    const w = m.waves.get(it.id);
    const [text, color, title]: [string, BadgeProps['color'], string] = cycleIds.has(it.id)
      ? ['Cycle', 'danger', 'Part of a dependency cycle']
      : w === undefined
        ? ['After cycle', 'warning', 'Depends on a dependency cycle; no wave']
        : [waveLabel({ wave: w, inCycle: false }), 'informative', `Wave ${w + 1}`];
    badge = (
      <Badge appearance="tint" shape="rounded" color={color} className="map-badge" title={title}>
        {text}
      </Badge>
    );
  }
  return (
    <>
      <div className="map-card-top">
        <span className="map-id">{`#${it.id}`}</span>
        {span && (
          <span className="map-from-items" title={spanTitle(span)}>
            From items
          </span>
        )}
        {badge}
      </div>
      <div className="map-card-title">{it.title}</div>
      <div className="map-card-foot">
        <StateBadge item={it} profile={profile} className="map-state" />
        {it.assignee ? <span className="map-assignee">{it.assignee}</span> : null}
        {it.points !== null && <span className="map-points">{`${it.points} pt`}</span>}
      </div>
    </>
  );
}

function Board({
  ctx,
  state,
  actions,
  visible,
  selected: sel,
  m,
  fromItems,
  axisTeam,
}: Props & { m: MapModel; fromItems: ReadonlyMap<number, ItemsSpan>; axisTeam: string | null }) {
  const { profile } = ctx;
  const scrollRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const arrows = useRef<{ draw(): void; chain(id: number | null): void } | null>(null);
  const hovered = useRef<number | null>(null);
  const edges: readonly Edge[] = m.edges;
  // The collapsed rows decide which cards are in the document: the arrows are taken again when it changes.
  const rowsKey = m.groups
    .map((g) => g.item?.id ?? null)
    .filter((k) => state.collapsed.has(k))
    .join(',');

  const cards = useMemo(() => {
    const typeColor = new Map(profile.types.map((t) => [t.name, hexColor(t.color)]));
    const cycleIds = new Set(m.cycles.flat());
    const out = new Map<number, { cls: string; style: CSSProperties | undefined; body: ReactNode }>();
    for (const g of m.groups)
      for (const it of g.cells.flat()) {
        const accent = typeColor.get(it.item_type) ?? null;
        let cls = `map-card s-${it.state_category}${accent ? '' : ' no-type'}`;
        if (cycleIds.has(it.id)) cls += ' is-cycle';
        else if (m.waves && !m.waves.has(it.id)) cls += ' is-behind';
        out.set(it.id, {
          cls,
          style: accent ? ({ '--type-color': accent } as CSSProperties) : undefined,
          body: <CardBody it={it} m={m} span={fromItems.get(it.id)} cycleIds={cycleIds} profile={profile} />,
        });
      }
    return out;
  }, [m, fromItems, profile]);

  useLayoutEffect(() => {
    const grid = gridRef.current;
    const scroll = scrollRef.current;
    if (!grid || !scroll) return;
    const cardEls = new Map<number, HTMLElement>();
    for (const c of grid.querySelectorAll<HTMLElement>('.map-card')) cardEls.set(Number(c.dataset['id']), c);
    const svg = svgRef.current;
    const paths: Arrow[] = [];
    if (svg) {
      const defs = document.createElementNS(SVG_NS, 'defs');
      const markerId = uid('map-arrowhead');
      defs.append(arrowMarker(markerId, 'map-arrowtip'));
      svg.append(defs);
      const open = new Set(m.openLinks.map((l) => l.edge));
      for (const edge of edges) {
        if (!cardEls.has(edge[0]) || !cardEls.has(edge[1])) continue;
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('class', open.has(edge) ? 'map-arrow' : 'map-arrow is-satisfied');
        path.setAttribute('marker-end', `url(#${markerId})`);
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
    // Drawn now, before the paint: new paths (other rows expanded) would show nothing until a resize.
    draw();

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
    window.addEventListener('resize', schedule);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', schedule);
      if (frame) cancelAnimationFrame(frame);
      svg?.replaceChildren();
      arrows.current = null;
    };
  }, [m, edges, rowsKey]);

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
    <div className="map-root">
      {!m.columns.some((c) => c.path !== null) && (
        <p className="map-note">The project has no iterations; every card is in the Unplanned column.</p>
      )}
      {axisTeam !== null && (
        <p className="map-note">
          {`Columns show ${axisTeam}'s sprints. A card from another team's sprint appears in the first column its dates overlap.`}
        </p>
      )}
      {edges.length > m.openLinks.length && <p className="map-note">{SATISFIED_NOTE}</p>}
      <NoMatch actions={actions} hidden={shown > 0} />
      <div className="map-scroll" tabIndex={0} role="region" aria-label="Planning map" ref={scrollRef}>
        <div
          className="map-grid"
          style={{ '--map-n': String(m.columns.length) } as CSSProperties}
          ref={gridRef}
          onMouseOver={(e) => hover(idOf(e.target))}
          onMouseLeave={() => hover(null)}
          onFocus={(e) => hover(idOf(e.target))}
          onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && hover(null)}
        >
          <div className="map-corner map-head" />
          {m.columns.map((c, i) => {
            const dates = shortRange(c.start, c.finish);
            return (
              <div key={i} className="map-colhead map-head">
                <div className="map-colname">{c.name}</div>
                {dates ? <div className="map-dates">{dates}</div> : null}
              </div>
            );
          })}
          {m.groups.map((g, gi) => {
            const key = g.item ? g.item.id : null;
            const isCollapsed = state.collapsed.has(key);
            const count = g.cells.reduce((n, c) => n + c.length, 0);
            return (
              <Fragment key={key ?? `u${gi}`}>
                <div className={`map-rowhead${isCollapsed ? ' is-collapsed' : ''}`}>
                  <button
                    type="button"
                    className="map-rowtoggle"
                    aria-expanded={!isCollapsed}
                    onClick={() => actions.toggleGroup(key)}
                  >
                    <span className="map-chevron">
                      {isCollapsed ? <ChevronRightRegular /> : <ChevronDownRegular />}
                    </span>
                    <span className="map-rowtitle">{g.item ? g.item.title : 'Ungrouped'}</span>
                  </button>
                  {isCollapsed && <span className="map-rowcount">{`(${count} cards)`}</span>}
                  {g.item && (
                    <div className="map-rowmeta">
                      <StateBadge item={g.item} profile={profile} className="map-state" />
                      <span className="map-id">{` #${g.item.id}`}</span>
                    </div>
                  )}
                </div>
                {g.cells.map((cell, ci) => (
                  <div key={ci} className={isCollapsed ? 'map-cell is-collapsed' : 'map-cell'}>
                    {!isCollapsed &&
                      cell.map((it) => {
                        const c = cards.get(it.id);
                        const selected = it.id === sel.id;
                        return (
                          <button
                            key={it.id}
                            type="button"
                            className={`${c?.cls ?? 'map-card'}${selected ? ' is-selected' : ''}`}
                            data-id={String(it.id)}
                            style={c?.style}
                            hidden={!visible(it.id)}
                            aria-pressed={selected}
                            onClick={() => actions.select(it.id)}
                            onDoubleClick={() => actions.openItem(it.id)}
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
          {edges.length > 0 && <svg className="map-arrows" aria-hidden="true" ref={svgRef} />}
        </div>
      </div>
    </div>
  );
}
