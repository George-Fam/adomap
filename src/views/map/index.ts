import type { ContentView, MapViewState, ViewActions, ViewContext } from '../contract';
import '../../styles/map.css';
import { arrowPath, dependencyChain, hexColor, type Box, type Edge } from '../shared/helpers';

const SVG_NS = 'http://www.w3.org/2000/svg';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function shortDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

export function renderMap(
  container: HTMLElement,
  ctx: ViewContext,
  state: MapViewState,
  actions: ViewActions,
): ContentView {
  container.replaceChildren();

  const { model: m, profile } = ctx;
  const root = el('div', 'map-root');
  container.append(root);

  const total = m.groups.reduce((n, g) => n + g.cells.reduce((k, c) => k + c.length, 0), 0);
  const hasIterations = m.columns.some((c) => c.path !== null);
  if (total === 0) {
    root.append(el('p', 'map-empty', 'No cards at these levels with the current profile.'));
    return { setFilter: () => undefined, setSelected: () => undefined, destroy: () => undefined };
  }

  const typeColor = new Map(profile.types.map((t) => [t.name, hexColor(t.color)]));
  const edges: readonly Edge[] = m.edges;
  const cycleIds = new Set(m.cycles.flat());

  if (!hasIterations) {
    root.append(el('p', 'map-note', 'The project has no iterations; every card is in the Unplanned column.'));
  }

  const scroll = el('div', 'map-scroll');
  scroll.tabIndex = 0;
  scroll.setAttribute('aria-label', 'Planning map');
  const grid = el('div', 'map-grid');
  grid.style.setProperty('--map-n', String(m.columns.length));
  scroll.append(grid);
  root.append(scroll);

  grid.append(el('div', 'map-corner map-head', ''));
  for (const c of m.columns) {
    const h = el('div', 'map-colhead map-head');
    h.append(el('div', 'map-colname', c.name));
    const dates = [shortDate(c.start), shortDate(c.finish)].filter((s) => s !== '').join(' - ');
    if (dates) h.append(el('div', 'map-dates', dates));
    grid.append(h);
  }

  const cardEls = new Map<number, HTMLElement>();

  for (const g of m.groups) {
    const key = g.item ? g.item.id : null;
    const isCollapsed = state.collapsed.has(key);
    const count = g.cells.reduce((n, c) => n + c.length, 0);
    const head = el('div', `map-rowhead${isCollapsed ? ' is-collapsed' : ''}`);
    const toggle = el('button', 'map-rowtoggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(!isCollapsed));
    toggle.append(el('span', 'map-chevron', isCollapsed ? '\u25B8' : '\u25BE'));
    toggle.append(el('span', 'map-rowtitle', g.item ? g.item.title : 'Ungrouped'));
    toggle.addEventListener('click', () => actions.toggleGroup(key));
    head.append(toggle);
    if (isCollapsed) head.append(el('span', 'map-rowcount', `(${count} cards)`));
    if (g.item) {
      const meta = el('div', 'map-rowmeta');
      meta.append(
        el('span', `map-state s-${g.item.state_category}`, g.item.state),
        el('span', 'map-id', ` #${g.item.id}`),
      );
      head.append(meta);
    }
    grid.append(head);

    for (const cell of g.cells) {
      const td = el('div', isCollapsed ? 'map-cell is-collapsed' : 'map-cell');
      if (isCollapsed) {
        grid.append(td);
        continue;
      }
      for (const it of cell) {
        const card = el('button', `map-card s-${it.state_category}`);
        card.type = 'button';
        card.dataset.id = String(it.id);
        const accent = typeColor.get(it.item_type);
        if (accent) card.style.setProperty('--type-color', accent);
        else card.classList.add('no-type');

        const top = el('div', 'map-card-top');
        top.append(el('span', 'map-id', `#${it.id}`));
        if (m.waves) {
          const w = m.waves.get(it.id);
          if (cycleIds.has(it.id)) {
            const b = el('span', 'map-badge cycle', 'Cycle');
            b.title = 'Part of a dependency cycle';
            top.append(b);
          } else if (w === undefined) {
            const b = el('span', 'map-badge behind', 'After cycle');
            b.title = 'Depends on a dependency cycle; no wave';
            top.append(b);
          } else {
            const b = el('span', 'map-badge wave', `W${w + 1}`);
            b.title = `Wave ${w + 1}`;
            top.append(b);
          }
        }
        if (cycleIds.has(it.id)) card.classList.add('is-cycle');
        else if (m.waves && !m.waves.has(it.id)) card.classList.add('is-behind');
        card.append(top, el('div', 'map-card-title', it.title));
        const foot = el('div', 'map-card-foot');
        foot.append(el('span', `map-state s-${it.state_category}`, it.state));
        if (it.assignee) foot.append(el('span', 'map-assignee', it.assignee));
        if (it.points !== null) foot.append(el('span', 'map-points', `${it.points} pt`));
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
    const marker = document.createElementNS(SVG_NS, 'marker');
    marker.setAttribute('id', 'map-arrowhead');
    marker.setAttribute('viewBox', '0 0 8 8');
    marker.setAttribute('refX', '7');
    marker.setAttribute('refY', '4');
    marker.setAttribute('markerWidth', '7');
    marker.setAttribute('markerHeight', '7');
    marker.setAttribute('orient', 'auto');
    const tip = document.createElementNS(SVG_NS, 'path');
    tip.setAttribute('d', 'M0 0 L8 4 L0 8 z');
    tip.setAttribute('class', 'map-arrowtip');
    marker.append(tip);
    defs.append(marker);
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
    grid.classList.toggle('has-chain', chain !== null);
    for (const [cid, card] of cardEls) card.classList.toggle('in-chain', chain?.has(cid) ?? false);
    for (const { path, edge } of paths) {
      path.classList.toggle('in-chain', chain !== null && chain.has(edge[0]) && chain.has(edge[1]));
    }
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
      for (const [id, card] of cardEls) card.hidden = !visible(id);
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
