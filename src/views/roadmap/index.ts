import type { WorkItem } from '../../api/generated/WorkItem';
import type { MapColumn } from '../../domain/mapModel';
import { isDone } from '../../domain/workspace';
import type { ContentView, ViewActions, ViewContext } from '../contract';
import '../../styles/roadmap.css';
import { childrenIndex, columnTiming, computeCard, type RoadmapCard } from './model';

const BASE_COL = 150;
const LABEL_W = 260;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function shortDate(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

function place(e: HTMLElement, first: number, last: number): void {
  e.style.setProperty('grid-column', `${first + 2} / ${last + 3}`);
}

interface Row {
  card: WorkItem;
  data: RoadmapCard;
  group: number;
  el: HTMLElement;
}

export function renderRoadmap(container: HTMLElement, ctx: ViewContext, actions: ViewActions): ContentView {
  container.replaceChildren();
  const { model, profile, asOf } = ctx;
  const root = el('div', 'rm-root');
  container.append(root);

  const cardCount = model.groups.reduce((n, g) => n + g.cells.reduce((k, c) => k + c.length, 0), 0);
  if (cardCount === 0) {
    root.append(el('p', 'rm-empty', 'No cards at these levels with the current profile.'));
    return { setFilter: () => undefined, setSelected: () => undefined, destroy: () => undefined };
  }

  const kids = childrenIndex(ctx.byId.values());
  const cols: readonly MapColumn[] = model.columns;
  const n = cols.length;

  // Header: toolbar.
  let showDone = false;
  let colW = BASE_COL;
  let visible: (id: number) => boolean = () => true;
  let selectedId: number | null = null;

  const bar = el('div', 'rm-toolbar');
  const doneLabel = el('label', 'rm-check');
  const doneBox = el('input');
  doneBox.type = 'checkbox';
  doneLabel.append(doneBox, document.createTextNode(' Show done'));
  const count = el('span', 'rm-count');
  const zoomBox = el('div', 'rm-zoom');
  const mkBtn = (text: string, label: string): HTMLButtonElement => {
    const b = el('button', 'rm-btn', text);
    b.type = 'button';
    b.setAttribute('aria-label', label);
    return b;
  };
  const out = mkBtn('−', 'Zoom out');
  const fit = mkBtn('Fit', 'Fit all sprints to the width');
  const inn = mkBtn('+', 'Zoom in');
  zoomBox.append(out, fit, inn);
  bar.append(doneLabel, count, zoomBox);

  const scroll = el('div', 'rm-scroll');
  scroll.tabIndex = 0;
  scroll.setAttribute('aria-label', 'Roadmap');
  root.append(bar, scroll);
  const grid = el('div', 'rm-grid');
  scroll.append(grid);
  grid.style.setProperty('--rm-n', String(n));
  grid.style.setProperty('--rm-label', `${LABEL_W}px`);

  const applyWidth = (w: number): void => {
    colW = Math.max(30, w);
    grid.style.setProperty('--rm-col', `${colW}px`);
  };
  const zoomBy = (f: number): void =>
    applyWidth(Math.min(BASE_COL * MAX_ZOOM, Math.max(BASE_COL * MIN_ZOOM, colW * f)));
  applyWidth(BASE_COL);

  // Header row.
  const head = el('div', 'rm-row rm-headrow');
  head.append(el('div', 'rm-label rm-headcell', 'Feature'));
  cols.forEach((c, i) => {
    const h = el('div', `rm-headcell rm-${columnTiming(cols, i, asOf)}`);
    h.append(el('div', 'rm-colname', c.name));
    const dates = [shortDate(c.start), shortDate(c.finish)].filter((s) => s !== '').join(' - ');
    if (dates) h.append(el('div', 'rm-coldates', dates));
    h.title = c.name + (dates ? ` (${dates})` : '');
    head.append(h);
  });
  grid.append(head);

  const rows: Row[] = [];
  const rowById = new Map<number, Row>();
  const groups: Array<{ el: HTMLElement; progress: HTMLElement; rows: Row[] }> = [];

  model.groups.forEach((g, gi) => {
    const gh = el('div', 'rm-grouprow');
    const title = g.item ? g.item.title : 'Ungrouped';
    const gt = el('span', 'rm-grouptitle', title);
    gt.title = title;
    gh.append(gt);
    if (g.item) gh.append(el('span', 'rm-id', `#${g.item.id}`));
    const progress = el('span', 'rm-groupprogress');
    gh.append(progress);
    grid.append(gh);
    const mine: Row[] = [];
    const cards = g.cells.flat();
    const computed = cards.map((card) => ({ card, data: computeCard(card, kids, cols, profile, asOf) }));
    computed.sort((a, b) => (a.data.span?.first ?? n) - (b.data.span?.first ?? n));
    for (const { card, data } of computed) {
      const row = buildRow(card, data, gi);
      mine.push(row);
      rows.push(row);
      rowById.set(card.id, row);
      grid.append(row.el);
    }
    groups.push({ el: gh, progress, rows: mine });
  });

  function buildRow(card: WorkItem, d: RoadmapCard, group: number): Row {
    const r = el('div', 'rm-row rm-card');
    const label = el('div', 'rm-label');
    const t = el('button', 'rm-title', card.title);
    t.type = 'button';
    t.title = card.title;
    t.addEventListener('click', () => actions.select(card.id));
    label.append(t);
    r.append(label);
    cols.forEach((_c, i) =>
      r.append(el('div', `rm-cell rm-${columnTiming(cols, i, asOf)}${i === n - 1 ? ' rm-last' : ''}`)),
    );

    const pctText = `${Math.round(d.pct * 100)}%`;
    const summary =
      `${card.title} (#${card.id}), ${card.state}, ${pctText} done` +
      (d.blocked > 0 ? `, ${d.blocked} blocked` : '') +
      (d.openDeps > 0 ? `, ${d.openDeps} open external dependencies` : '');
    if (d.span) {
      const b = el('button', 'rm-bar');
      b.type = 'button';
      b.dataset['cat'] = card.state_category;
      b.style.setProperty('--rm-pct', `${(d.pct * 100).toFixed(1)}%`);
      place(b, d.span.first, d.span.last);
      b.title = summary;
      b.setAttribute('aria-label', summary);
      b.append(el('span', 'rm-fill'));
      const marks = el('span', 'rm-marks');
      if (d.blocked > 0) marks.append(el('span', 'rm-mark rm-blocked', `⛔ ${d.blocked}`));
      if (d.openDeps > 0) marks.append(el('span', 'rm-mark rm-dep', `⇄ ${d.openDeps}`));
      marks.append(el('span', 'rm-pct', pctText));
      b.append(marks);
      b.addEventListener('click', () => actions.select(card.id));
      r.append(b);
    }
    if (d.openUnplanned > 0) {
      const h = el('button', 'rm-hatch');
      h.type = 'button';
      place(h, n - 1, n - 1);
      const txt = `${d.openUnplanned} open item${d.openUnplanned === 1 ? '' : 's'} without an iteration`;
      h.title = txt;
      h.setAttribute('aria-label', `${card.title}: ${txt}`);
      h.textContent = String(d.openUnplanned);
      h.addEventListener('click', () => actions.select(card.id));
      r.append(h);
    }
    if (d.target) {
      const tick = el('span', `rm-target${d.target.late ? ' rm-late' : ''}`);
      place(tick, d.target.column, d.target.column);
      tick.style.setProperty('--rm-at', `${(Math.min(1, Math.max(0, d.target.frac)) * 100).toFixed(1)}%`);
      tick.title = `Target ${shortDate(card.target)}${d.target.late ? ' (late)' : ''}`;
      r.append(tick);
    }
    return { card, data: d, group, el: r };
  }

  const refresh = (): void => {
    let shown = 0;
    for (const g of groups) {
      let pts = 0;
      let donePts = 0;
      let cnt = 0;
      let dn = 0;
      let vis = 0;
      for (const r of g.rows) {
        const show = visible(r.card.id) && (showDone || !isDone(r.card));
        r.el.hidden = !show;
        if (!show) continue;
        vis += 1;
        pts += r.data.points;
        donePts += r.data.donePoints;
        cnt += r.data.count;
        dn += r.data.done;
      }
      g.el.hidden = vis === 0;
      const pct = pts > 0 ? donePts / pts : cnt > 0 ? dn / cnt : 0;
      g.progress.textContent = `${vis} ${vis === 1 ? 'card' : 'cards'} · ${Math.round(pct * 100)}%`;
      shown += vis;
    }
    count.textContent = `${shown} of ${cardCount}`;
  };
  refresh();

  doneBox.addEventListener('change', () => {
    showDone = doneBox.checked;
    refresh();
  });
  out.addEventListener('click', () => zoomBy(1 / 1.25));
  inn.addEventListener('click', () => zoomBy(1.25));
  fit.addEventListener('click', () => applyWidth((scroll.clientWidth - LABEL_W - 2) / n));

  // Drag to pan, ctrl+wheel to zoom.
  let drag: { x: number; y: number; left: number; top: number; id: number; moved: boolean } | null = null;
  const onDown = (e: PointerEvent): void => {
    if (e.button !== 0 || (e.target as Element).closest('button, input, label')) return;
    drag = {
      x: e.clientX,
      y: e.clientY,
      left: scroll.scrollLeft,
      top: scroll.scrollTop,
      id: e.pointerId,
      moved: false,
    };
  };
  const onMove = (e: PointerEvent): void => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
    if (!drag.moved) {
      drag.moved = true;
      scroll.setPointerCapture(e.pointerId);
      scroll.classList.add('rm-panning');
    }
    scroll.scrollLeft = drag.left - dx;
    scroll.scrollTop = drag.top - dy;
  };
  const onUp = (e: PointerEvent): void => {
    if (!drag || e.pointerId !== drag.id) return;
    if (drag.moved && scroll.hasPointerCapture(e.pointerId)) scroll.releasePointerCapture(e.pointerId);
    scroll.classList.remove('rm-panning');
    drag = null;
  };
  const onWheel = (e: WheelEvent): void => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    zoomBy(e.deltaY < 0 ? 1.1 : 1 / 1.1);
  };
  scroll.addEventListener('pointerdown', onDown);
  scroll.addEventListener('pointermove', onMove);
  scroll.addEventListener('pointerup', onUp);
  scroll.addEventListener('pointercancel', onUp);
  scroll.addEventListener('wheel', onWheel, { passive: false });

  return {
    setFilter(v) {
      visible = v;
      refresh();
    },
    setSelected(id) {
      if (selectedId !== null) rowById.get(selectedId)?.el.classList.remove('rm-selected');
      selectedId = id;
      const r = id === null ? undefined : rowById.get(id);
      if (!r) return;
      r.el.classList.add('rm-selected');
      if (!r.el.hidden) r.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    },
    destroy() {
      scroll.removeEventListener('pointerdown', onDown);
      scroll.removeEventListener('pointermove', onMove);
      scroll.removeEventListener('pointerup', onUp);
      scroll.removeEventListener('pointercancel', onUp);
      scroll.removeEventListener('wheel', onWheel);
    },
  };
}
