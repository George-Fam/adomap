import type { WorkItem } from '../../api/generated/WorkItem';
import { isBlocked, isDone } from '../../domain/workspace';
import '../../styles/waves.css';
import type { ContentView, ViewActions, ViewContext } from '../contract';
import { arrowPath, dependencyChain } from '../map/helpers';
import { button, h, uid } from '../shell/dom';
import { CARD_H, CARD_W, layoutWaves, linkedIds, type WaveLayout } from './layout';
import { clampScale, fitScale, scrollAfterZoom } from './viewport';

const SVG_NS = 'http://www.w3.org/2000/svg';
const DRAG_THRESHOLD = 3;
/** Card font size at scale 1, in px. Card sizes in waves.css are in em of this. */
const BASE_FONT = 13;

/** Settings kept while the app runs, so a data refresh does not reset them. Null: default. */
let showUnlinkedPref: boolean | null = null;
let showDonePref = false;
let allArrowsPref = false;
let scalePref = 1;

const px = (n: number): string => `${Math.round(n * 100) / 100}px`;

function message(container: HTMLElement, ...lines: string[]): ContentView {
  container.replaceChildren(h('div', { class: 'wv-empty' }, ...lines.map((l) => h('p', {}, l))));
  return { setFilter: () => undefined, setSelected: () => undefined, destroy: () => undefined };
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Cards laid out in dependency waves: columns are waves (everything a card depends on is in an
 * earlier column), rows are the groups. The board scrolls natively; zoom lays it out again at the
 * new scale (no bitmap scaling, so text stays sharp).
 */
export function renderWaves(container: HTMLElement, ctx: ViewContext, actions: ViewActions): ContentView {
  const { model, profile } = ctx;
  const waves = model.waves;
  const lanesIn = model.groups.map((g) => ({ key: g.item?.id ?? null, item: g.item, cards: g.cells.flat() }));
  const allCards = lanesIn.flatMap((l) => l.cards);
  const total = allCards.length;
  if (total === 0) return message(container, 'No cards at these levels with the current profile.');
  if (waves === null) {
    return message(
      container,
      'Waves need dependency links (predecessor / successor) between work items, and this data has none.',
      'The profile decides which link types count as dependencies. Check its link settings if the server has such links.',
    );
  }

  const edges = model.edges;
  const linked = linkedIds(edges);
  const cycleIds = new Set(model.cycles.flat());
  const doneIds = new Set(allCards.filter(isDone).map((c) => c.id));
  let showUnlinked = showUnlinkedPref ?? edges.length === 0;
  let showDone = showDonePref;
  let allArrows = allArrowsPref;
  let scale = scalePref;
  let visible: (id: number) => boolean = () => true;
  let layout: WaveLayout | null = null;
  let selected: number | null = null;
  let hovered: number | null = null;

  // Header
  const count = h('span', { class: 'wv-count' });
  const doneBtn = button('', () => {
    showDone = !showDone;
    showDonePref = showDone;
    relayout();
  });
  doneBtn.title =
    'Completed and removed cards. Hiding them does not change readiness: a card is ready when no predecessor is open.';
  const unlinkedBtn = button('', () => {
    showUnlinked = !showUnlinked;
    showUnlinkedPref = showUnlinked;
    relayout();
  });
  unlinkedBtn.title = 'Cards with no dependency link at all. They can start any time, so they go in wave 1.';
  const arrowsBtn = button('All arrows', () => {
    allArrows = !allArrows;
    allArrowsPref = allArrows;
    syncToggles();
    setChain();
  });
  arrowsBtn.title = 'Draw every dependency faintly. Off: only the chain of the hovered or selected card.';
  const zoomOut = button('−', () => zoomCentre(1 / 1.25));
  zoomOut.setAttribute('aria-label', 'Zoom out');
  const zoomLabel = h('span', { class: 'wv-zoomlabel', 'aria-live': 'polite' });
  const fitBtn = button('Fit', () => fit());
  fitBtn.setAttribute('aria-label', 'Fit the board to the view');
  const zoomIn = button('+', () => zoomCentre(1.25));
  zoomIn.setAttribute('aria-label', 'Zoom in');
  const note = h('span', { class: 'wv-note' });
  const bar = h(
    'div',
    { class: 'wv-bar' },
    count,
    doneBtn,
    unlinkedBtn,
    arrowsBtn,
    h('span', { class: 'wv-zoom', role: 'group', 'aria-label': 'Zoom' }, zoomOut, fitBtn, zoomIn),
    zoomLabel,
    h('span', { class: 'wv-hint' }, 'Drag or scroll to pan, Ctrl + wheel to zoom'),
    note,
  );

  // A 2 x 2 grid: corner, wave header strip, lane label strip, board. The board is the scroll
  // container; the strips clip and follow its scroll, so cards never slide under them.
  const content = h('div', { class: 'wv-content' });
  const headInner = h('div', { class: 'wv-inner' });
  const labelInner = h('div', { class: 'wv-inner' });
  const headStrip = h('div', { class: 'wv-headstrip', 'aria-hidden': 'true' }, headInner);
  const labelStrip = h('div', { class: 'wv-labelstrip' }, labelInner);
  const empty = h('p', { class: 'wv-none', hidden: true }, 'No card matches the filters.');
  const board = h('div', { class: 'wv-board' }, content, empty);
  const viewport = h(
    'div',
    { class: 'wv-view', tabindex: '0', role: 'region', 'aria-label': 'Dependency waves board' },
    h('div', { class: 'wv-corner', 'aria-hidden': 'true' }),
    headStrip,
    labelStrip,
    board,
  );
  container.replaceChildren(h('div', { class: 'wv' }, bar, viewport));

  const bandEls = lanesIn.map((_, i) => h('div', { class: `wv-band${i % 2 ? ' odd' : ''}` }));
  const labelEls = lanesIn.map((l) => {
    const title = l.item ? l.item.title : 'Ungrouped';
    const meta = h('span', { class: 'wv-lane-meta' });
    // The lane box is a div (a button would centre its content); the sticky inner part is the button.
    const parts = [h('span', { class: 'wv-lane-title' }, title), meta];
    let inner: HTMLElement;
    if (l.item) {
      const it = l.item;
      inner = button('', () => actions.select(it.id), 'wv-lane-inner');
      inner.title = `${title} #${it.id}`;
      inner.append(...parts);
    } else inner = h('span', { class: 'wv-lane-inner' }, ...parts);
    const el = h('div', { class: 'wv-lane' }, inner);
    labelInner.append(el);
    return { el, meta, item: l.item };
  });
  content.append(...bandEls);

  // Arrows
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'wv-arrows');
  svg.setAttribute('aria-hidden', 'true');
  const tipId = uid('wv-tip');
  const tipOnId = uid('wv-tip-on');
  const defs = document.createElementNS(SVG_NS, 'defs');
  for (const [id, cls] of [
    [tipId, 'wv-tip'],
    [tipOnId, 'wv-tip on'],
  ] as const) {
    const marker = document.createElementNS(SVG_NS, 'marker');
    marker.setAttribute('id', id);
    marker.setAttribute('viewBox', '0 0 8 8');
    marker.setAttribute('refX', '7');
    marker.setAttribute('refY', '4');
    marker.setAttribute('markerWidth', '7');
    marker.setAttribute('markerHeight', '7');
    marker.setAttribute('orient', 'auto');
    const tip = document.createElementNS(SVG_NS, 'path');
    tip.setAttribute('d', 'M0 0 L8 4 L0 8 z');
    tip.setAttribute('class', cls);
    marker.append(tip);
    defs.append(marker);
  }
  svg.append(defs);
  const paths = edges.map((edge) => {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('class', 'wv-arrow');
    path.setAttribute('marker-end', `url(#${tipId})`);
    svg.append(path);
    return { path, edge };
  });
  content.append(svg);

  // Cards
  const cardEls = new Map<number, HTMLButtonElement>();
  const waveLabel = (id: number): string => {
    if (cycleIds.has(id)) return 'on a dependency cycle';
    const w = waves.get(id);
    return w === undefined ? 'after a dependency cycle' : `wave ${w + 1}`;
  };
  const makeCard = (it: WorkItem): HTMLButtonElement => {
    const done = isDone(it);
    const ready = !done && ctx.ready.has(it.id);
    const cls = ['wv-card', `s-${it.state_category}`];
    if (done) cls.push('is-done');
    if (ready) cls.push('is-ready');
    if (isBlocked(it, profile)) cls.push('is-blocked');
    if (cycleIds.has(it.id)) cls.push('is-cycle');
    else if (!waves.has(it.id)) cls.push('is-behind');
    const top = h(
      'span',
      { class: 'wv-card-top' },
      h('span', { class: 'wv-chip' }, done ? `✓ ${it.state}` : it.state),
      h('span', { class: 'wv-id' }, `#${it.id}`),
    );
    if (it.points !== null) top.append(h('span', { class: 'wv-pts' }, `${it.points} pt`));
    const card = h('button', { type: 'button', class: cls.join(' '), 'aria-pressed': 'false' }, top);
    card.append(h('span', { class: 'wv-title' }, it.title));
    const extra = [it.state, waveLabel(it.id)];
    if (ready) extra.push('ready to start');
    card.title = `#${it.id} ${it.title}\n${extra.join(' · ')}`;
    card.dataset.id = String(it.id);
    card.addEventListener('click', () => actions.select(it.id));
    card.addEventListener('dblclick', () => actions.openItem(it.id));
    return card;
  };
  for (const it of allCards) {
    const c = makeCard(it);
    cardEls.set(it.id, c);
    content.append(c);
  }

  function syncToggles(): void {
    const n = layout?.unlinked ?? 0;
    unlinkedBtn.hidden = n === 0 || edges.length === 0;
    unlinkedBtn.textContent = `Unlinked cards: ${showUnlinked ? 'shown' : 'hidden'} (${n})`;
    unlinkedBtn.setAttribute('aria-pressed', String(showUnlinked));
    doneBtn.hidden = doneIds.size === 0;
    doneBtn.textContent = `Done cards: ${showDone ? 'shown' : 'hidden'} (${doneIds.size})`;
    doneBtn.setAttribute('aria-pressed', String(showDone));
    arrowsBtn.setAttribute('aria-pressed', String(allArrows));
    arrowsBtn.hidden = edges.length === 0;
  }

  /** New layout (filters or toggles changed), then draw it at the current scale. */
  function relayout(): void {
    const l = layoutWaves({
      lanes: lanesIn,
      waves: waves as Map<number, number>,
      edges,
      visible: (id) => visible(id) && (showDone || !doneIds.has(id)),
      showUnlinked,
    });
    layout = l;

    headInner.replaceChildren(
      ...l.columns.map((col) => {
        const name = col.wave === null ? 'Cycle / after cycle' : `Wave ${col.wave + 1}`;
        const el = h(
          'div',
          { class: `wv-head${col.wave === null ? ' rest' : ''}` },
          h('strong', {}, name),
          h('span', {}, `· ${plural(col.count, 'card')}`),
        );
        el.title = `${name}: ${plural(col.count, 'card')} shown`;
        el.dataset.x = String(col.x);
        el.dataset.w = String(col.width);
        return el;
      }),
    );

    const boxes = new Map(l.lanes.map((b) => [b.lane, b]));
    lanesIn.forEach((_, i) => {
      const b = boxes.get(i);
      const band = bandEls[i] as HTMLElement;
      const lab = labelEls[i];
      band.hidden = !b;
      if (lab) lab.el.hidden = !b;
      if (!b || !lab) return;
      for (const e of [band, lab.el]) {
        e.dataset.y = String(b.top);
        e.dataset.h = String(b.height);
      }
      lab.meta.textContent = lab.item ? `#${lab.item.id} · ${plural(b.count, 'card')}` : plural(b.count, 'card');
    });
    for (const [id, card] of cardEls) card.hidden = !l.cards.has(id);

    const nWaves = l.columns.filter((c) => c.wave !== null).length;
    count.textContent = `${l.cards.size} of ${plural(total, 'card')} · ${plural(nWaves, 'wave')} shown`;
    const onCycle = cycleIds.size;
    const behind = allCards.filter((c) => !waves?.has(c.id) && !cycleIds.has(c.id)).length;
    note.textContent =
      onCycle + behind > 0 ? `${onCycle} on a dependency cycle, ${behind} after one: no wave, see the last column` : '';
    empty.hidden = l.cards.size > 0;
    syncToggles();
    setChain();
    draw();
  }

  /** Positions and sizes at the current scale. All in real pixels: nothing is bitmap-scaled. */
  function draw(): void {
    const l = layout;
    if (!l) return;
    const s = scale;
    content.style.setProperty('--wz-font', px(BASE_FONT * s));
    content.style.setProperty('--w', px(l.width * s));
    content.style.setProperty('--h', px(l.height * s));
    headInner.style.setProperty('--w', px(l.width * s));
    labelInner.style.setProperty('--h', px(l.height * s));
    for (const el of headInner.children) {
      if (!(el instanceof HTMLElement)) continue;
      el.style.setProperty('--x', px(Number(el.dataset.x) * s));
      el.style.setProperty('--w', px(Number(el.dataset.w) * s));
    }
    lanesIn.forEach((_, i) => {
      const band = bandEls[i] as HTMLElement;
      const lab = labelEls[i]?.el;
      if (band.hidden) return;
      const y = px(Number(band.dataset.y) * s);
      const hh = px(Number(band.dataset.h) * s);
      band.style.setProperty('--y', y);
      band.style.setProperty('--h', hh);
      band.style.setProperty('--w', px(l.width * s));
      lab?.style.setProperty('--y', y);
      lab?.style.setProperty('--h', hh);
    });
    for (const [id, card] of cardEls) {
      const p = l.cards.get(id);
      if (!p) continue;
      card.style.setProperty('--x', px(p.x * s));
      card.style.setProperty('--y', px(p.y * s));
    }
    svg.setAttribute('width', String(Math.ceil(l.width * s)));
    svg.setAttribute('height', String(Math.ceil(l.height * s)));
    const box = (p: { x: number; y: number }): { left: number; top: number; width: number; height: number } => ({
      left: p.x * s,
      top: p.y * s,
      width: CARD_W * s,
      height: CARD_H * s,
    });
    for (const { path, edge } of paths) {
      const a = l.cards.get(edge[0]);
      const b = l.cards.get(edge[1]);
      path.classList.toggle('gone', !a || !b);
      path.setAttribute('d', a && b ? arrowPath(box(a), box(b)) : '');
    }
    zoomLabel.textContent = `${Math.round(s * 100)}%`;
    syncStrips();
  }

  function setChain(): void {
    const id = hovered ?? selected;
    const chain = id !== null && cardEls.has(id) && linked.has(id) ? dependencyChain(id, edges) : null;
    content.classList.toggle('has-chain', chain !== null);
    content.classList.toggle('all-arrows', allArrows);
    for (const [cid, card] of cardEls) card.classList.toggle('in-chain', chain?.has(cid) ?? false);
    for (const { path, edge } of paths) {
      const on = chain !== null && chain.has(edge[0]) && chain.has(edge[1]);
      path.classList.toggle('on', on);
      path.setAttribute('marker-end', `url(#${on ? tipOnId : tipId})`);
    }
  }

  // Scrolling: the strips follow the board. A strip scrolled by the browser (focus on a lane label)
  // moves the board instead.
  function syncStrips(): void {
    if (headStrip.scrollLeft !== board.scrollLeft) headStrip.scrollLeft = board.scrollLeft;
    if (labelStrip.scrollTop !== board.scrollTop) labelStrip.scrollTop = board.scrollTop;
  }
  board.addEventListener('scroll', syncStrips, { passive: true });
  labelStrip.addEventListener('scroll', () => {
    if (labelStrip.scrollTop !== board.scrollTop) board.scrollTop = labelStrip.scrollTop;
  });
  headStrip.addEventListener('scroll', () => {
    if (headStrip.scrollLeft !== board.scrollLeft) board.scrollLeft = headStrip.scrollLeft;
  });

  // Zoom: lay out again at the new scale, keep the anchor point still. Wheel zoom is batched per frame.
  function zoomTo(next: number, ax: number, ay: number): void {
    const to = clampScale(next);
    if (to === scale) return;
    const at = scrollAfterZoom({ left: board.scrollLeft, top: board.scrollTop }, scale, to, ax, ay);
    scale = to;
    scalePref = to;
    draw();
    board.scrollLeft = at.left;
    board.scrollTop = at.top;
    syncStrips();
  }
  function zoomCentre(f: number): void {
    zoomTo(scale * f, board.clientWidth / 2, board.clientHeight / 2);
  }
  function fit(): void {
    if (!layout || board.clientWidth < 1) return;
    scale = fitScale(board.clientWidth, board.clientHeight, layout.width, layout.height);
    scalePref = scale;
    draw();
    board.scrollLeft = 0;
    board.scrollTop = 0;
  }
  let wheel = { factor: 1, ax: 0, ay: 0 };
  let frame = 0;
  viewport.addEventListener(
    'wheel',
    (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const r = board.getBoundingClientRect();
      const step = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.002));
      wheel = { factor: wheel.factor * step, ax: e.clientX - r.left, ay: e.clientY - r.top };
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const w = wheel;
        wheel = { factor: 1, ax: 0, ay: 0 };
        zoomTo(scale * w.factor, w.ax, w.ay);
      });
    },
    { passive: false },
  );

  // Drag the background to pan (scrolls the board).
  let drag: { id: number; x: number; y: number; moved: boolean } | null = null;
  viewport.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !(e.target instanceof Element) || e.target.closest('button')) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
    try {
      viewport.setPointerCapture(e.pointerId);
    } catch {
      // Not an active pointer (synthetic event): pan without capture.
    }
  });
  viewport.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) < DRAG_THRESHOLD) return;
    drag.moved = true;
    viewport.classList.add('is-dragging');
    board.scrollLeft -= dx;
    board.scrollTop -= dy;
    drag.x = e.clientX;
    drag.y = e.clientY;
  });
  const endDrag = (e: PointerEvent): void => {
    if (!drag || e.pointerId !== drag.id) return;
    if (viewport.hasPointerCapture(e.pointerId)) viewport.releasePointerCapture(e.pointerId);
    viewport.classList.remove('is-dragging');
    drag = null;
  };
  viewport.addEventListener('pointerup', endDrag);
  viewport.addEventListener('pointercancel', endDrag);

  viewport.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === '+' || e.key === '=') zoomCentre(1.25);
    else if (e.key === '-') zoomCentre(1 / 1.25);
    else if (e.key === '0') fit();
    else return;
    e.preventDefault();
  });

  // Hover and keyboard focus show a card's chain.
  const idOf = (t: EventTarget | null): number | null => {
    const c = t instanceof Element ? t.closest<HTMLElement>('.wv-card') : null;
    return c ? Number(c.dataset.id) : null;
  };
  content.addEventListener('pointerover', (e) => {
    const id = idOf(e.target);
    if (id !== hovered) {
      hovered = id;
      setChain();
    }
  });
  content.addEventListener('pointerleave', () => {
    hovered = null;
    setChain();
  });
  content.addEventListener('focusin', (e) => {
    hovered = idOf(e.target);
    setChain();
  });
  content.addEventListener('focusout', () => {
    hovered = null;
    setChain();
  });

  relayout();

  return {
    setFilter(v) {
      visible = v;
      relayout();
    },
    setSelected(id) {
      if (selected !== null) {
        const prev = cardEls.get(selected);
        prev?.classList.remove('is-selected');
        prev?.setAttribute('aria-pressed', 'false');
      }
      selected = id;
      const card = id === null ? undefined : cardEls.get(id);
      if (card) {
        card.classList.add('is-selected');
        card.setAttribute('aria-pressed', 'true');
      }
      setChain();
      if (card && !card.hidden) card.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    },
    destroy() {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
    },
  };
}
