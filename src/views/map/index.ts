import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { visibleLevels, type MapColumn, type MapModel } from '../../domain/mapModel';
import '../../styles/map.css';
import { arrowPath, dependencyChain, hexColor, matchesFilters, type Box, type Edge, type Filters } from './helpers';

/**
 * The model as the view can use it. `edges` (predecessor, successor card ids) and the column dates are
 * not in `MapModel` yet; when the domain adds them under these names the view picks them up.
 */
type ViewModel = Omit<MapModel, 'columns'> & {
  columns: (MapColumn & { start?: string | null; finish?: string | null })[];
  edges?: readonly Edge[];
};

const SVG_NS = 'http://www.w3.org/2000/svg';
const cleanups = new WeakMap<HTMLElement, () => void>();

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
  model: MapModel,
  profile: Profile,
  actions: { openItem(id: number): void; setLevels?(group: number, card: number): void },
): void {
  cleanups.get(container)?.();
  cleanups.delete(container);
  container.replaceChildren();

  const m = model as ViewModel;
  const root = el('div', 'map-root');
  container.append(root);

  const total = m.groups.reduce((n, g) => n + g.cells.reduce((k, c) => k + c.length, 0), 0);
  const hasIterations = m.columns.some((c) => c.path !== null);
  const levels = levelPicker(profile, m.groupLevel, m.cardLevel, actions.setLevels);
  if (total === 0) {
    const bar = el('div', 'map-toolbar');
    bar.append(levels);
    root.append(
      bar,
      el('p', 'map-empty', 'No items to show at these levels. Pick other levels, Refresh, or check the profile.'),
    );
    return;
  }

  const typeColor = new Map(profile.types.map((t) => [t.name, hexColor(t.color)]));
  const edges: readonly Edge[] = m.edges ?? [];
  const cycleIds = new Set(m.cycles.flat());
  const filters: Filters = { query: '', showClosed: true };

  // Toolbar
  const bar = el('div', 'map-toolbar');
  const search = el('input', 'map-search');
  search.type = 'search';
  search.placeholder = 'Search title or #id';
  search.setAttribute('aria-label', 'Search cards by title or id');
  const closedLabel = el('label', 'map-check');
  const closed = el('input');
  closed.type = 'checkbox';
  closed.checked = true;
  closedLabel.append(closed, el('span', undefined, 'Show completed and removed'));
  const count = el('span', 'map-count');
  count.setAttribute('role', 'status');
  bar.append(levels, search, closedLabel, count);
  root.append(bar);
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
  const cardItems = new Map<number, WorkItem>();

  for (const g of m.groups) {
    const head = el('div', 'map-rowhead');
    if (g.item) {
      head.append(el('div', 'map-rowtitle', g.item.title));
      const meta = el('div', 'map-rowmeta');
      meta.append(
        el('span', `map-state s-${g.item.state_category}`, g.item.state),
        el('span', 'map-id', ` #${g.item.id}`),
      );
      head.append(meta);
    } else {
      head.append(el('div', 'map-rowtitle', 'Ungrouped'));
    }
    grid.append(head);

    for (const cell of g.cells) {
      const td = el('div', 'map-cell');
      for (const it of cell) {
        cardItems.set(it.id, it);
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
        card.addEventListener('click', () => actions.openItem(it.id));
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

  const applyFilters = (): void => {
    let shown = 0;
    for (const [id, card] of cardEls) {
      const it = cardItems.get(id) as WorkItem;
      const ok = matchesFilters(it, filters);
      card.hidden = !ok;
      if (ok) shown += 1;
    }
    count.textContent = `${shown} of ${cardEls.size} cards`;
    drawArrows();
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

  search.addEventListener('input', () => {
    filters.query = search.value;
    applyFilters();
  });
  closed.addEventListener('change', () => {
    filters.showClosed = closed.checked;
    applyFilters();
  });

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
  cleanups.set(container, () => {
    ro?.disconnect();
    window.removeEventListener('resize', schedule);
    if (frame) cancelAnimationFrame(frame);
    paths = [];
  });

  applyFilters();
}

/**
 * "Rows" and "Cards" selects over the visible levels. Cards offer only the row level and the levels
 * below it; picking the row level itself shows one flat row.
 */
function levelPicker(
  profile: Profile,
  groupLevel: number,
  cardLevel: number,
  setLevels: ((group: number, card: number) => void) | undefined,
): HTMLElement {
  const visible = visibleLevels(profile);
  const wrap = el('div', 'map-levels');
  const select = (label: string, options: number[], value: number): HTMLSelectElement => {
    const lab = el('label', 'map-level');
    const sel = el('select');
    for (const i of options) {
      const o = el('option', undefined, profile.levels[i]?.name ?? `Level ${i + 1}`);
      o.value = String(i);
      o.selected = i === value;
      sel.append(o);
    }
    sel.disabled = !setLevels || options.length < 2;
    lab.append(el('span', undefined, label), sel);
    wrap.append(lab);
    return sel;
  };
  const rows = select('Rows', visible, groupLevel);
  const cards = select(
    'Cards',
    visible.filter((i) => i >= groupLevel),
    cardLevel,
  );
  rows.addEventListener('change', () => {
    const g = Number(rows.value);
    // Keep the card level if it is still at or below the rows; else take the next level down.
    const c = cardLevel >= g ? cardLevel : (visible.find((i) => i > g) ?? g);
    setLevels?.(g, c);
  });
  cards.addEventListener('change', () => setLevels?.(groupLevel, Number(cards.value)));
  return wrap;
}
