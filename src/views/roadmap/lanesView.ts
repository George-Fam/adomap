import type { Snapshot } from '../../api/generated/Snapshot';
import type { ConflictKind } from '../../domain/roadmapConflicts';
import type { ContentView, ViewActions, ViewContext } from '../contract';
import '../../styles/lanes.css';
import { s as svg } from '../shared/chart/svg';
import { h } from '../shared/dom';
import { emptyState, noCardsState } from '../shared/emptyState';
import { shortDate, shortRange } from '../shared/format';
import { blockedMark } from './marks';
import {
  buildLanes,
  type Lane,
  type LaneCard,
  type LaneExtra,
  type LaneLink,
  type LaneSprint,
  type LanesModel,
} from './lanes';

const DAY = 86_400_000;

/** The lanes of the Roadmap and what they need besides the view context. */
export interface LanesInput {
  snapshot: Snapshot;
  /** The active project's team is empty: an "Other" lane holds what no selected team does. */
  wholeProject: boolean;
}

const fmtRange = (a: number, b: number): string =>
  shortRange(new Date(a).toISOString(), new Date(b - DAY).toISOString());

const laneName = (l: Lane): string => (l.other ? 'Other' : l.team);

/** The Roadmap's conflict kinds (`findConflicts`), worded for a cross-lane dependency. */
const CONFLICT_NOTE: Record<ConflictKind, string> = {
  unplanned: 'no sprint yet',
  same: "starts in the predecessor's last sprint",
  before: 'starts before the predecessor ends',
};

/**
 * The Roadmap as stacked team lanes (#153): one lane per selected team, each with its own sprint
 * columns, on a shared month axis; one bar per card in its owning lane, with an "also in" mark;
 * arrows for dependencies between lanes, red on a planning conflict (the Roadmap's rules, #151); a mark for dependencies on items outside the selected teams.
 */
export function renderLanes(
  container: HTMLElement,
  ctx: ViewContext,
  actions: ViewActions,
  input: LanesInput,
): ContentView {
  container.replaceChildren();
  const root = h('div', { class: 'rm-root ln-root' });
  container.append(root);
  const data = buildLanes(input.snapshot, ctx.model, ctx.profile, ctx.asOf, input.wholeProject);
  const none = { setFilter: () => undefined, setSelected: () => undefined, destroy: () => undefined };
  if (data.cards.length === 0) {
    root.append(noCardsState(ctx, actions));
    return none;
  }
  const axis = data.axis;
  if (!axis) {
    root.append(
      emptyState('No sprint has dates, so there is no timeline. Set start and finish dates on the iterations.'),
    );
    return none;
  }

  const last = data.extras[data.extras.length - 1];
  const span = last ? { start: axis.start, end: last.end } : axis;
  let showDone = false;
  const off = new Set<number>();
  let visible: (id: number) => boolean = () => true;
  let selected: number | null = null;
  const shown = (): LaneCard[] =>
    data.cards.filter((c) => !off.has(c.lane.index) && visible(c.card.id) && (showDone || c.open));

  const bar = h('div', { class: 'rm-toolbar ln-toolbar' });
  const chips = data.lanes.map((l) => {
    const box = h('input', { type: 'checkbox' });
    box.checked = true;
    box.addEventListener('change', () => {
      if (box.checked) off.delete(l.index);
      else off.add(l.index);
      draw();
    });
    const cadence = cadenceOf(l.sprints);
    return h(
      'label',
      { class: `ln-chip ${laneClass(l)}`, title: l.other ? 'Items no selected team holds' : l.team },
      box,
      h('span', { class: 'ln-swatch' }),
      laneName(l),
      cadence ? h('span', { class: 'ln-sub' }, cadence) : '',
    );
  });
  const doneBox = h('input', { type: 'checkbox' });
  doneBox.addEventListener('change', () => {
    showDone = doneBox.checked;
    draw();
  });
  const count = h('span', { class: 'rm-count' });
  bar.append(
    h('span', { class: 'ln-sub' }, 'Lanes'),
    ...chips,
    h('label', { class: 'rm-check' }, doneBox, ' Show done'),
    count,
  );
  const scroll = h('div', { class: 'rm-scroll ln-scroll', tabindex: '0', 'aria-label': 'Roadmap, team lanes' });
  root.append(bar, scroll);

  let width = 0;
  let frame = 0;
  function draw(): void {
    const label = width < 1100 ? 200 : 260;
    const days = (span.end - span.start) / DAY;
    const ppd = Math.max(4, (width - label - 4) / days);
    const p: Paint = { data, axis: span, ppd, label, w: Math.round(days * ppd), cards: shown(), actions, selected };
    scroll.replaceChildren();
    scroll.style.setProperty('--ln-label', `${label}px`);
    scroll.style.setProperty('--ln-w', `${p.w}px`);
    cancelAnimationFrame(frame);
    frame = paint(scroll, p);
    count.textContent = `${p.cards.length} of ${data.cards.length}`;
  }
  const ro = new ResizeObserver(() => {
    const w = scroll.clientWidth;
    if (w > 0 && Math.abs(w - width) > 1) {
      width = w;
      draw();
    }
  });
  ro.observe(scroll);
  width = scroll.clientWidth || 1000;
  draw();

  return {
    setFilter(v) {
      visible = v;
      draw();
    },
    setSelected(id) {
      selected = id;
      scroll.querySelectorAll('.ln-sel').forEach((e) => e.classList.remove('ln-sel'));
      if (id === null) return;
      const row = scroll.querySelector(`.ln-card[data-id="${id}"]`);
      row?.classList.add('ln-sel');
      row?.scrollIntoView({ block: 'nearest' });
    },
    destroy() {
      ro.disconnect();
      cancelAnimationFrame(frame);
    },
  };
}

/** "2-week sprints" when every dated sprint of the lane has the same length in whole weeks. */
function cadenceOf(sprints: readonly LaneSprint[]): string {
  const weeks = new Set(sprints.map((s) => Math.round((s.end - s.start) / (7 * DAY))));
  const [w] = [...weeks];
  return weeks.size === 1 && w !== undefined && w > 0 ? `${w}-week sprints` : '';
}

/** Each lane takes one of six colours, by position; "Other" is neutral. */
function laneClass(l: Lane): string {
  return l.other ? 'ln-other' : `ln-t${l.index % 6}`;
}

interface Paint {
  data: LanesModel;
  axis: { start: number; end: number };
  ppd: number;
  label: number;
  w: number;
  cards: LaneCard[];
  actions: ViewActions;
  selected: number | null;
}

const X = (p: Paint, t: number): number => Math.round(((t - p.axis.start) / DAY) * p.ppd);

/** Month ticks along the shared date axis. */
function monthAxis(p: Paint): HTMLElement {
  const track = h('div', { class: 'ln-track' });
  const d = new Date(p.axis.start);
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  for (; d.getTime() < (p.data.axis?.end ?? p.axis.end); d.setMonth(d.getMonth() + 1)) {
    const tick = h(
      'span',
      { class: 'ln-month' },
      d.toLocaleDateString(undefined, { month: 'short', year: d.getMonth() === 0 ? 'numeric' : undefined }),
    );
    tick.style.left = `${Math.max(0, X(p, d.getTime()))}px`;
    track.append(tick);
  }
  return track;
}

function sprintCells(p: Paint, l: Lane): HTMLElement {
  const track = h('div', { class: 'ln-track ln-sprints' });
  for (const s of l.sprints) {
    const cur = p.data.now >= s.start && p.data.now < s.end;
    const c = h(
      'div',
      { class: `ln-sprint${cur ? ' ln-cur' : ''}` },
      h('b', {}, s.name),
      h('span', { 'data-from': shortDate(new Date(s.start).toISOString()) }, fmtRange(s.start, s.end)),
    );
    c.style.left = `${X(p, s.start)}px`;
    c.style.width = `${X(p, s.end) - X(p, s.start)}px`;
    c.title = `${l.team}: ${s.name}, ${fmtRange(s.start, s.end)}`;
    track.append(c);
  }
  for (const x of p.data.extras) track.append(extraCell(p, x));
  return track;
}

/** The header of a Later or Unplanned column, after the lane's sprints. */
function extraCell(p: Paint, x: LaneExtra): HTMLElement {
  const c = h('div', { class: 'ln-sprint ln-extra' }, h('b', {}, x.name));
  c.style.left = `${X(p, x.start)}px`;
  c.style.width = `${X(p, x.end) - X(p, x.start)}px`;
  c.title = x.name;
  return c;
}

/** Faint sprint boundaries of a lane (and its current sprint's tint) behind its rows. */
function bands(p: Paint, l: Lane): HTMLElement {
  const b = h('div', { class: 'ln-bands' });
  for (const s of l.sprints) {
    const c = h('i', { class: p.data.now >= s.start && p.data.now < s.end ? 'ln-curband' : '' });
    c.style.left = `${X(p, s.start)}px`;
    c.style.width = `${X(p, s.end) - X(p, s.start)}px`;
    b.append(c);
  }
  for (const x of p.data.extras) {
    const c = h('i', { class: 'ln-extraband' });
    c.style.left = `${X(p, x.start)}px`;
    c.style.width = `${X(p, x.end) - X(p, x.start)}px`;
    b.append(c);
  }
  return b;
}

function linksOf(p: Paint, c: LaneCard): { waits: LaneLink[]; holds: LaneLink[] } {
  return { waits: p.data.links.filter((l) => l.succ === c), holds: p.data.links.filter((l) => l.pred === c) };
}

function cardBar(c: LaneCard, p: Paint): HTMLElement {
  const track = h('div', { class: 'ln-track ln-cardtrack' });
  const pct = `${Math.round(c.d.pct * 100)}%`;
  const text = `${c.card.title} (#${c.card.id}), ${laneName(c.lane)}, ${c.card.state}, ${pct} done`;
  if (c.from === null || c.to === null) {
    const hatch = h(
      'button',
      { class: 'rm-hatch ln-hatch', type: 'button', 'aria-label': `${c.card.title}: unplanned` },
      'unplanned',
    );
    hatch.addEventListener('click', () => p.actions.select(c.card.id));
    const col = p.data.extras.find((x) => x.path === null);
    if (col) {
      hatch.style.right = 'auto';
      hatch.style.left = `${X(p, col.start) + 1}px`;
      hatch.style.width = `${X(p, col.end) - X(p, col.start) - 2}px`;
    }
    track.append(hatch);
    return track;
  }
  const b = h('button', { class: 'ln-bar', type: 'button', title: text, 'aria-label': text });
  b.dataset['cat'] = c.card.state_category;
  b.style.left = `${X(p, c.from) + 1}px`;
  b.style.width = `${Math.max(14, X(p, c.to) - X(p, c.from) - 2)}px`;
  b.style.setProperty('--rm-pct', `${(c.d.pct * 100).toFixed(1)}%`);
  const marks = h('span', { class: 'rm-marks' });
  if (c.d.blocked > 0) marks.append(h('span', { class: 'rm-mark' }, blockedMark(), String(c.d.blocked)));
  const { waits, holds } = linksOf(p, c);
  for (const [list, word] of [
    [waits, 'needs'],
    [holds, 'blocks'],
  ] as const) {
    if (!list.length) continue;
    const clash = list.some((l) => l.clash);
    const other = (l: LaneLink): LaneCard => (word === 'needs' ? l.pred : l.succ);
    const title = list
      .map(
        (l) =>
          `${word === 'needs' ? 'Waits on' : 'Holds up'} ${laneName(other(l).lane)}: ${other(l).card.title}${l.conflict ? ` (${CONFLICT_NOTE[l.conflict]})` : ''}`,
      )
      .join('\n');
    marks.append(h('span', { class: `rm-mark ln-dep${clash ? ' ln-clash' : ''}`, title }, `${word} ${list.length}`));
  }
  marks.append(h('span', { class: 'rm-pct' }, pct));
  b.append(h('span', { class: 'rm-fill' }), marks);
  b.addEventListener('click', () => p.actions.select(c.card.id));
  track.append(b);
  return track;
}

function labelCell(c: LaneCard, p: Paint): HTMLElement {
  const l = h('div', { class: 'ln-labelcell' });
  const t = h('button', { class: 'rm-title', type: 'button', title: c.card.title }, c.card.title);
  t.addEventListener('click', () => p.actions.select(c.card.id));
  l.append(t);
  if (c.alsoIn.length) {
    const names = c.alsoIn.join(', ');
    const also = h('span', { class: 'ln-also', title: `Also in ${names}`, 'aria-label': `also in ${names}` });
    for (const team of c.alsoIn) {
      const lane = p.data.lanes.find((x) => x.team === team);
      if (lane) also.append(h('i', { class: `ln-dot ${laneClass(lane)}` }));
    }
    also.append(`also in ${c.alsoIn.length}`);
    l.append(also);
  }
  const outside = [...c.waitsOn, ...c.blocks];
  if (outside.length) {
    const lines = [
      ...c.waitsOn.map((id) => `Waits on #${id}, outside the selected teams`),
      ...c.blocks.map((id) => `Holds up #${id}, outside the selected teams`),
    ];
    const first = outside[0] as number;
    const out = h(
      'button',
      { class: 'ln-outside', type: 'button', title: `${lines.join('\n')}\nClick to open #${first}.` },
      `↗ ${outside.length}`,
    );
    out.setAttribute('aria-label', `${lines.join('; ')}. Open #${first}`);
    out.addEventListener('click', () => p.actions.openItem(first));
    l.append(out);
  }
  return l;
}

function arrows(host: HTMLElement, p: Paint, rows: Map<number, HTMLElement>): void {
  host.querySelector('.ln-arrows')?.remove();
  const base = host.getBoundingClientRect();
  const sv = svg('svg', {
    class: 'ln-arrows',
    width: host.scrollWidth,
    height: host.scrollHeight,
    'aria-hidden': 'true',
  });
  sv.append(
    svg(
      'defs',
      {},
      ...(['ok', 'clash'] as const).map((k) =>
        svg(
          'marker',
          { id: `ln-ah-${k}`, viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 7, markerHeight: 7, orient: 'auto' },
          svg('path', { d: 'M0,0 L8,4 L0,8 z', class: `ln-ah-${k}` }),
        ),
      ),
    ),
  );
  for (const l of p.data.links) {
    const a = rows.get(l.pred.card.id)?.querySelector('.ln-bar');
    const b = rows.get(l.succ.card.id)?.querySelector('.ln-bar');
    if (!a || !b) continue;
    const ra = a.getBoundingClientRect();
    const rb = b.getBoundingClientRect();
    const x1 = ra.right - base.left;
    const y1 = ra.top + ra.height / 2 - base.top;
    const x2 = rb.left - base.left;
    const y2 = rb.top + rb.height / 2 - base.top;
    const k = l.clash ? 'clash' : 'ok';
    const dx = Math.max(24, Math.abs(x2 - x1) / 2);
    const path = svg('path', {
      d: `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`,
      class: `ln-arrow ln-arrow-${k}`,
      'marker-end': `url(#ln-ah-${k})`,
    });
    path.append(
      svg(
        'title',
        {},
        `${laneName(l.pred.lane)}: ${l.pred.card.title} -> ${laneName(l.succ.lane)}: ${l.succ.card.title}${l.conflict ? ` (${CONFLICT_NOTE[l.conflict]})` : ''}`,
      ),
    );
    sv.append(path);
  }
  host.append(sv);
}

/** One lane per team, stacked, on the shared axis. Returns the animation frame that draws the arrows. */
function paint(host: HTMLElement, p: Paint): number {
  const body = h('div', { class: 'ln-body' });
  body.append(
    h(
      'div',
      { class: 'ln-row ln-stickyhead' },
      h('div', { class: 'ln-labelcell ln-headlabel' }, 'Team / card'),
      monthAxis(p),
    ),
  );
  const rows = new Map<number, HTMLElement>();
  for (const l of p.data.lanes) {
    const mine = p.cards.filter((c) => c.lane === l).sort((a, b) => (a.from ?? Infinity) - (b.from ?? Infinity));
    if (!mine.length && l.other) continue;
    const pts = mine.reduce((n, c) => n + c.d.points, 0);
    const done = mine.reduce((n, c) => n + c.d.donePoints, 0);
    const cnt = mine.reduce((n, c) => n + c.d.count, 0);
    const dn = mine.reduce((n, c) => n + c.d.done, 0);
    const pct = pts > 0 ? done / pts : cnt > 0 ? dn / cnt : 0;
    const lane = h('section', { class: `ln-lane ${laneClass(l)}`, 'aria-label': laneName(l) });
    lane.append(
      h(
        'div',
        { class: 'ln-row ln-lanehead' },
        h(
          'div',
          { class: 'ln-labelcell ln-lanetitle' },
          h('span', { class: 'ln-swatch' }),
          h('b', { title: laneName(l) }, laneName(l)),
          h(
            'span',
            { class: 'ln-sub' },
            `${mine.length} ${mine.length === 1 ? 'card' : 'cards'} · ${Math.round(pct * 100)}%`,
          ),
        ),
        l.other ? h('div', { class: 'ln-track ln-sub ln-othernote' }, 'Not in a selected team') : sprintCells(p, l),
      ),
    );
    const rowsEl = h('div', { class: 'ln-rows' });
    rowsEl.append(bands(p, l));
    for (const c of mine) {
      const row = h(
        'div',
        { class: `ln-row ln-card${p.selected === c.card.id ? ' ln-sel' : ''}`, 'data-id': String(c.card.id) },
        labelCell(c, p),
        cardBar(c, p),
      );
      rows.set(c.card.id, row);
      rowsEl.append(row);
    }
    lane.append(rowsEl);
    body.append(lane);
  }
  host.append(body);
  // A sprint too narrow for its dates shows its first day; the cell's title has both.
  for (const e of body.querySelectorAll<HTMLElement>('.ln-sprint span[data-from]'))
    if (e.scrollWidth > e.clientWidth) e.textContent = e.dataset['from'] ?? '';
  const today = h('div', { class: 'ln-today', title: `As of ${shortDate(new Date(p.data.now).toISOString())}` });
  today.style.left = `${p.label + X(p, p.data.now)}px`;
  body.append(today);
  return requestAnimationFrame(() => arrows(body, p, rows));
}
