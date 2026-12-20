import type { ContentView, MapViewState, ViewActions, ViewContext } from '../contract';
import type { WorkItem } from '../../api/generated/WorkItem';
import { withoutIdleColumns } from '../../domain/mapModel';
import { defaultTeamAxis } from '../../domain/teamAxis';
import { isBlocked } from '../../domain/workspace';
import '../../styles/map.css';
import { arrowPath, dependencyChain, hexColor, type Box, type Edge } from '../shared/helpers';
import { h } from '../shared/dom';
import { shortRange, waveLabel } from '../shared/format';
import { noCardsState, noMatchState } from '../shared/emptyState';
import { SVG_NS, arrowMarker, highlightChain } from '../shared/graph';

export function renderMap(
  container: HTMLElement,
  ctx: ViewContext,
  state: MapViewState,
  actions: ViewActions,
): ContentView {
  container.replaceChildren();

  const { profile } = ctx;
  // The whole project: the default team's sprints; a card of another team's sprint sits in the
  // first one its dates overlap.
  const axis = defaultTeamAxis(ctx.model, ctx.forecastTeams);
  const m = withoutIdleColumns(axis?.model ?? ctx.model);
  const stateChip = (it: WorkItem): HTMLElement =>
    h(
      'span',
      { class: `chip map-state s-${it.state_category}${isBlocked(it, profile) ? ' is-blocked' : ''}` },
      it.state,
    );
  const root = h('div', { class: 'map-root' });
  container.append(root);

  const total = m.groups.reduce((n, g) => n + g.cells.reduce((k, c) => k + c.length, 0), 0);
  const hasIterations = m.columns.some((c) => c.path !== null);
  if (total === 0) {
    root.append(noCardsState(ctx, actions));
    return { setFilter: () => undefined, setSelected: () => undefined, destroy: () => undefined };
  }

  const typeColor = new Map(profile.types.map((t) => [t.name, hexColor(t.color)]));
  const edges: readonly Edge[] = m.edges;
  const cycleIds = new Set(m.cycles.flat());

  if (!hasIterations) {
    root.append(h('p', { class: 'map-note' }, 'The project has no iterations; every card is in the Unplanned column.'));
  }

  if (axis) {
    root.append(
      h(
        'p',
        { class: 'map-note' },
        `The columns are ${axis.team}'s sprints. A card in another team's sprint sits in the first of them its dates overlap.`,
      ),
    );
  }

  const scroll = h('div', { class: 'map-scroll' });
  scroll.tabIndex = 0;
  scroll.setAttribute('aria-label', 'Planning map');
  const grid = h('div', { class: 'map-grid' });
  grid.style.setProperty('--map-n', String(m.columns.length));
  scroll.append(grid);
  const none = noMatchState(actions);
  none.hidden = true;
  root.append(none, scroll);

  grid.append(h('div', { class: 'map-corner map-head' }));
  for (const c of m.columns) {
    const head = h('div', { class: 'map-colhead map-head' });
    head.append(h('div', { class: 'map-colname' }, c.name));
    const dates = shortRange(c.start, c.finish);
    if (dates) head.append(h('div', { class: 'map-dates' }, dates));
    grid.append(head);
  }

  const cardEls = new Map<number, HTMLElement>();

  for (const g of m.groups) {
    const key = g.item ? g.item.id : null;
    const isCollapsed = state.collapsed.has(key);
    const count = g.cells.reduce((n, c) => n + c.length, 0);
    const head = h('div', { class: `map-rowhead${isCollapsed ? ' is-collapsed' : ''}` });
    const toggle = h('button', { class: 'map-rowtoggle' });
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(!isCollapsed));
    toggle.append(h('span', { class: 'map-chevron' }, isCollapsed ? '\u25B8' : '\u25BE'));
    toggle.append(h('span', { class: 'map-rowtitle' }, g.item ? g.item.title : 'Ungrouped'));
    toggle.addEventListener('click', () => actions.toggleGroup(key));
    head.append(toggle);
    if (isCollapsed) head.append(h('span', { class: 'map-rowcount' }, `(${count} cards)`));
    if (g.item) {
      const meta = h('div', { class: 'map-rowmeta' });
      meta.append(stateChip(g.item), h('span', { class: 'map-id' }, ` #${g.item.id}`));
      head.append(meta);
    }
    grid.append(head);

    for (const cell of g.cells) {
      const td = h('div', { class: isCollapsed ? 'map-cell is-collapsed' : 'map-cell' });
      if (isCollapsed) {
        grid.append(td);
        continue;
      }
      for (const it of cell) {
        const card = h('button', { class: `map-card s-${it.state_category}` });
        card.type = 'button';
        card.dataset.id = String(it.id);
        const accent = typeColor.get(it.item_type);
        if (accent) card.style.setProperty('--type-color', accent);
        else card.classList.add('no-type');

        const top = h('div', { class: 'map-card-top' });
        top.append(h('span', { class: 'map-id' }, `#${it.id}`));
        if (m.waves) {
          const w = m.waves.get(it.id);
          if (cycleIds.has(it.id)) {
            const b = h('span', { class: 'chip map-badge cycle' }, 'Cycle');
            b.title = 'Part of a dependency cycle';
            top.append(b);
          } else if (w === undefined) {
            const b = h('span', { class: 'chip map-badge behind' }, 'After cycle');
            b.title = 'Depends on a dependency cycle; no wave';
            top.append(b);
          } else {
            const b = h('span', { class: 'chip map-badge wave' }, waveLabel({ wave: w, inCycle: false }));
            b.title = `Wave ${w + 1}`;
            top.append(b);
          }
        }
        if (cycleIds.has(it.id)) card.classList.add('is-cycle');
        else if (m.waves && !m.waves.has(it.id)) card.classList.add('is-behind');
        card.append(top, h('div', { class: 'map-card-title' }, it.title));
        const foot = h('div', { class: 'map-card-foot' });
        foot.append(stateChip(it));
        if (it.assignee) foot.append(h('span', { class: 'map-assignee' }, it.assignee));
        if (it.points !== null) foot.append(h('span', { class: 'map-points' }, `${it.points} pt`));
        card.append(foot);
        card.setAttribute('aria-pressed', 'false');
        card.addEventListener('click', () => actions.select(it.id));
        card.addEventListener('dblclick', () => actions.openItem(it.id));
        cardEls.set(it.id, card);
        td.append(card);
      }
      grid.append(td);
    }
  }

  // Arrow overlay
  let svg: SVGSVGElement | null = null;
  let paths: { path: SVGPathElement; edge: Edge }[] = [];
  if (edges.length > 0) {
    svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'map-arrows');
    svg.setAttribute('aria-hidden', 'true');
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
    grid.append(svg);
  }

  const boxOf = (card: HTMLElement): Box => ({
    left: card.offsetLeft,
    top: card.offsetTop,
    width: card.offsetWidth,
    height: card.offsetHeight,
  });
  // offsetLeft/Top are relative to the nearest positioned ancestor: the cell. Walk up to the grid.
  const boxInGrid = (card: HTMLElement): Box => {
    const b = boxOf(card);
    let p = card.offsetParent as HTMLElement | null;
    while (p && p !== grid) {
      b.left += p.offsetLeft;
      b.top += p.offsetTop;
      p = p.offsetParent as HTMLElement | null;
    }
    return b;
  };

  const drawArrows = (): void => {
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

  const setChain = (id: number | null): void => {
    const chain = id === null || edges.length === 0 ? null : dependencyChain(id, edges);
    highlightChain(grid, cardEls, paths, chain, 'in-chain');
  };
  const idOf = (t: EventTarget | null): number | null => {
    const card = t instanceof HTMLElement ? t.closest<HTMLElement>('.map-card') : null;
    return card ? Number(card.dataset.id) : null;
  };
  grid.addEventListener('mouseover', (e) => setChain(idOf(e.target)));
  grid.addEventListener('mouseleave', () => setChain(null));
  grid.addEventListener('focusin', (e) => setChain(idOf(e.target)));
  grid.addEventListener('focusout', () => setChain(null));

  let frame = 0;
  const schedule = (): void => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      drawArrows();
    });
  };
  const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
  ro?.observe(grid);
  ro?.observe(scroll);
  scroll.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('resize', schedule);

  drawArrows();

  let selected: number | null = null;
  return {
    setFilter(visible) {
      let shown = 0;
      for (const [id, card] of cardEls) {
        card.hidden = !visible(id);
        if (!card.hidden) shown += 1;
      }
      none.hidden = shown > 0;
      drawArrows();
    },
    setSelected(id) {
      if (selected !== null) {
        const prev = cardEls.get(selected);
        prev?.classList.remove('is-selected');
        prev?.setAttribute('aria-pressed', 'false');
      }
      selected = id;
      const card = id === null ? undefined : cardEls.get(id);
      if (!card) return;
      card.classList.add('is-selected');
      card.setAttribute('aria-pressed', 'true');
      if (card.offsetParent !== null) card.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    },
    destroy() {
      ro?.disconnect();
      window.removeEventListener('resize', schedule);
      if (frame) cancelAnimationFrame(frame);
      paths = [];
    },
  };
}
