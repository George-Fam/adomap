import type { WorkItem } from '../../api/generated/WorkItem';
import { withoutIdleColumns, type MapColumn } from '../../domain/mapModel';
import { childrenIndex, isDone } from '../../domain/workspace';
import type { ContentView, ViewActions, ViewContext } from '../contract';
import '../../styles/roadmap.css';
import { s as svg } from '../shared/chart/svg';
import { columnTiming, computeCard, type RoadmapCard } from './model';
import { h } from '../shared/dom';
import { shortDate } from '../shared/format';
import { dragToPan } from '../shared/pan';
import { emptyState, noCardsState, noMatchState } from '../shared/emptyState';

const BASE_COL = 150;
const LABEL_W = 260;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2;
/** A re-render this soon after the last one is a data refresh: keep the user's scroll. */
const REFRESH_MS = 1500;
let kept: { left: number; at: number } | null = null;

function place(e: HTMLElement, first: number, last: number): void {
  e.style.setProperty('grid-column', `${first + 2} / ${last + 3}`);
}

interface Row {
  card: WorkItem;
  data: RoadmapCard;
  group: number;
  el: HTMLElement;
}

/** The blocked mark of a bar: a small stop sign in the app's critical colour, labelled for screen readers. */
function blockedMark(): SVGSVGElement {
  const mark = svg(
    'svg',
    { class: 'rm-blocked-icon', viewBox: '0 0 12 12', width: 14, height: 14, role: 'img', 'aria-label': 'blocked' },
    svg('polygon', {
      class: 'rm-blocked-sign',
      points: '3.5,0.5 8.5,0.5 11.5,3.5 11.5,8.5 8.5,11.5 3.5,11.5 0.5,8.5 0.5,3.5',
    }),
    svg('rect', { class: 'rm-blocked-bar', x: 3, y: 5, width: 6, height: 2, rx: 0.5 }),
  );
  return mark;
}

export function renderRoadmap(container: HTMLElement, ctx: ViewContext, actions: ViewActions): ContentView {
  container.replaceChildren();
  const { profile, asOf } = ctx;
  const model = withoutIdleColumns(ctx.model);
  const root = h('div', { class: 'rm-root' });
  container.append(root);

  const cardCount = model.groups.reduce((n, g) => n + g.cells.reduce((k, c) => k + c.length, 0), 0);
  if (cardCount === 0) {
    root.append(noCardsState(ctx, actions));
    return { setFilter: () => undefined, setSelected: () => undefined, destroy: () => undefined };
  }

  if (model.columns.every((c) => !c.start && !c.finish)) {
    root.append(
      emptyState('No sprint has dates, so there is no timeline. Set start and finish dates on the iterations.'),
    );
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

  const bar = h('div', { class: 'rm-toolbar' });
  const doneLabel = h('label', { class: 'rm-check' });
  const doneBox = h('input');
  doneBox.type = 'checkbox';
  doneLabel.append(doneBox, document.createTextNode(' Show done'));
  const count = h('span', { class: 'rm-count' });
  const zoomBox = h('div', { class: 'rm-zoom' });
  const mkBtn = (text: string, label: string): HTMLButtonElement => {
    const b = h('button', { class: 'rm-btn' }, text);
    b.type = 'button';
    b.setAttribute('aria-label', label);
    return b;
  };
  const out = mkBtn('−', 'Zoom out');
  const fit = mkBtn('Fit', 'Fit all sprints to the width');
  const inn = mkBtn('+', 'Zoom in');
  zoomBox.append(out, fit, inn);
  bar.append(doneLabel, count, zoomBox);

  const scroll = h('div', { class: 'rm-scroll' });
  scroll.tabIndex = 0;
  scroll.setAttribute('aria-label', 'Roadmap');
  const none = noMatchState(actions);
  none.hidden = true;
  const doneOnly = emptyState('Every matching card is done.', {
    label: 'Show done',
    run: () => {
      doneBox.checked = true;
      doneBox.dispatchEvent(new Event('change'));
    },
  });
  doneOnly.hidden = true;
  root.append(bar, none, doneOnly, scroll);
  const grid = h('div', { class: 'rm-grid' });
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
  const head = h('div', { class: 'rm-row rm-headrow' });
  // The label column lists the cards: named by their level, from the profile.
  head.append(h('div', { class: 'rm-label rm-headcell' }, profile.levels[model.cardLevel]?.name ?? 'Cards'));
  cols.forEach((c, i) => {
    const cell = h('div', { class: `rm-headcell rm-${columnTiming(cols, i, asOf)}` });
    cell.append(h('div', { class: 'rm-colname' }, c.name));
    const dates = [shortDate(c.start), shortDate(c.finish)].filter((s) => s !== '').join(' - ');
    if (dates) cell.append(h('div', { class: 'rm-coldates' }, dates));
    cell.title = c.name + (dates ? ` (${dates})` : '');
    head.append(cell);
  });
  grid.append(head);

  const rows: Row[] = [];
  const rowById = new Map<number, Row>();
  const groups: Array<{ el: HTMLElement; progress: HTMLElement; rows: Row[] }> = [];

  model.groups.forEach((g, gi) => {
    const gh = h('div', { class: 'rm-grouprow' });
    const title = g.item ? g.item.title : 'Ungrouped';
    const gt = h('span', { class: 'rm-grouptitle' }, title);
    gt.title = title;
    const gin = h('div', { class: 'rm-groupin' });
    gin.append(gt);
    if (g.item) gin.append(h('span', { class: 'rm-id' }, `#${g.item.id}`));
    const progress = h('span', { class: 'rm-groupprogress' });
    gin.append(progress);
    gh.append(gin);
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
    const r = h('div', { class: 'rm-row rm-card' });
    const label = h('div', { class: 'rm-label' });
    const t = h('button', { class: 'rm-title' }, card.title);
    t.type = 'button';
    t.title = card.title;
    t.addEventListener('click', () => actions.select(card.id));
    label.append(t);
    r.append(label);
    // Each background cell sits in its own column: auto-placed cells would skip the columns a bar
    // occupies and spill into extra columns past the last sprint.
    cols.forEach((_c, i) => {
      const cell = h('div', { class: `rm-cell rm-${columnTiming(cols, i, asOf)}${i === n - 1 ? ' rm-last' : ''}` });
      place(cell, i, i);
      r.append(cell);
    });

    const pctText = `${Math.round(d.pct * 100)}%`;
    const summary =
      `${card.title} (#${card.id}), ${card.state}, ${pctText} done` +
      (d.blocked > 0 ? `, ${d.blocked} blocked` : '') +
      (d.openDeps > 0 ? `, ${d.openDeps} open external dependencies` : '');
    if (d.span) {
      const b = h('button', { class: 'rm-bar' });
      b.type = 'button';
      b.dataset['cat'] = card.state_category;
      b.style.setProperty('--rm-pct', `${(d.pct * 100).toFixed(1)}%`);
      place(b, d.span.first, d.span.last);
      b.title = summary;
      b.setAttribute('aria-label', summary);
      b.append(h('span', { class: 'rm-fill' }));
      const marks = h('span', { class: 'rm-marks' });
      if (d.blocked > 0) marks.append(h('span', { class: 'rm-mark rm-blocked' }, blockedMark(), String(d.blocked)));
      if (d.openDeps > 0) marks.append(h('span', { class: 'rm-mark rm-dep' }, `⇄ ${d.openDeps}`));
      marks.append(h('span', { class: 'rm-pct' }, pctText));
      b.append(marks);
      b.addEventListener('click', () => actions.select(card.id));
      r.append(b);
    }
    if (d.openUnplanned > 0) {
      const hatch = h('button', { class: 'rm-hatch' });
      hatch.type = 'button';
      place(hatch, n - 1, n - 1);
      const txt = `${d.openUnplanned} open item${d.openUnplanned === 1 ? '' : 's'} without an iteration`;
      hatch.title = txt;
      hatch.setAttribute('aria-label', `${card.title}: ${txt}`);
      hatch.textContent = String(d.openUnplanned);
      hatch.addEventListener('click', () => actions.select(card.id));
      r.append(hatch);
    }
    if (d.target) {
      const tick = h('span', { class: `rm-target${d.target.late ? ' rm-late' : ''}` });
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
    const onlyDone = shown === 0 && !showDone && rows.some((r) => visible(r.card.id));
    none.hidden = shown > 0 || onlyDone;
    doneOnly.hidden = !onlyDone;
  };
  refresh();

  doneBox.addEventListener('change', () => {
    showDone = doneBox.checked;
    refresh();
  });
  out.addEventListener('click', () => zoomBy(1 / 1.25));
  inn.addEventListener('click', () => zoomBy(1.25));
  fit.addEventListener('click', () => applyWidth((scroll.clientWidth - LABEL_W - 2) / n));

  // Open with the current sprint near the left and one past column before it. A refresh keeps the
  // scroll the user left.
  if (kept !== null && Date.now() - kept.at < REFRESH_MS) scroll.scrollLeft = kept.left;
  else {
    const cur = cols.findIndex((_c, i) => columnTiming(cols, i, asOf) === 'current');
    if (cur > 0) {
      // The columns start right after the pinned label: a whole number of columns, so the first
      // visible sprint is never cut. The browser would clamp a larger scroll to a partial column.
      const max = Math.max(0, scroll.scrollWidth - scroll.clientWidth);
      scroll.scrollLeft = Math.floor(Math.min((cur - 1) * colW, max) / colW) * colW;
    }
  }
  const onScroll = (): void => {
    kept = { left: scroll.scrollLeft, at: Date.now() };
  };
  scroll.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  // Drag to pan, ctrl+wheel to zoom.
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
      onScroll();
      scroll.removeEventListener('scroll', onScroll);
      stopPan();
      scroll.removeEventListener('wheel', onWheel);
    },
  };
}
