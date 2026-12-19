import { scaleLinear } from 'd3-scale';
import '../../../styles/burndown.css';
import { isAppError } from '../../../api/client';
import type { HistoryItem } from '../../../api/generated/HistoryItem';
import type { HistorySnapshot } from '../../../api/generated/HistorySnapshot';
import type { Profile } from '../../../api/generated/Profile';
import { calendarDays, columnEnd, columnStart } from '../../../domain/sprints';
import { isBlocked, isDone, isInProgress } from '../../../domain/workspace';
import { axisBottom, axisLeft } from '../../shared/chart/axes';
import { mountChart, type ChartHandle } from '../../shared/chart/frame';
import { formatNumber, linearScale } from '../../shared/chart/layout';
import { drawLine, drawStackedArea, type Point as XY } from '../../shared/chart/marks';
import { s } from '../../shared/chart/svg';
import type { Tip } from '../../shared/chart/tooltip';
import { h } from '../../shared/dom';
import type { PaceChart, PaceChartView, PaceContext } from './types';

/** The history request takes at most 60 instants: the start of the sprint and the end of each day. */
const MAX_DAYS = 59;

const READY = 'var(--s-proposed)';
const PROGRESS = 'var(--s-in_progress)';
const BLOCKED = 'var(--crit)';
const IDEAL = 'var(--fg)';

type Status = 'ready' | 'progress' | 'blocked';

interface Mini {
  id: number;
  title: string;
  points: number;
}

/** What a day changed: cards finished, cards that joined the sprint, cards that became blocked. */
interface Events {
  completed: Mini[];
  added: Mini[];
  blocked: Mini[];
}

/** One boundary: the start of the sprint (`index` 0) or the end of day `index`. */
interface Point {
  index: number;
  label: string;
  /** Null while the boundary is not reached yet. */
  remaining: Record<Status, number> | null;
  events: Events | null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** `YYYY-MM-DDTHH:MM:SSZ`, the form the history request and its answer use. */
function canonical(t: Date): string {
  return `${t.toISOString().slice(0, 19)}Z`;
}

/**
 * The sprint's day boundaries: local midnights from the first day to the midnight after the last
 * (`columnStart`, `columnEnd`: whole local days, #91). Null without dates.
 */
function dayBoundaries(start: number | null, end: number | null): Date[] | null {
  if (start === null || end === null) return null;
  const first = new Date(start);
  const days = calendarDays(start, end - 1) + 1;
  if (days < 1) return null;
  return Array.from(
    { length: days + 1 },
    (_, k) => new Date(first.getFullYear(), first.getMonth(), first.getDate() + k),
  );
}

/**
 * Open points of a snapshot by status, and each counted card's status. Done is the profile's
 * completed category. "Blocked or waiting" is a blocked state of the profile (as the Blockers view
 * and the Sprint view's Blocked tile count) plus the "ready" rule of the map: a direct predecessor
 * that is still open.
 */
function classify(
  snap: HistorySnapshot,
  profile: Profile,
  visible: (id: number) => boolean,
): { sum: Record<Status, number>; status: Map<number, Status | 'done'> } {
  const all = new Map<number, HistoryItem>();
  for (const it of [...snap.predecessors, ...snap.items]) all.set(it.id, it);
  const waiting = new Set<number>();
  for (const d of snap.dependencies) {
    const p = all.get(d.predecessor);
    if (p && !isDone(p)) waiting.add(d.successor);
  }
  const sum: Record<Status, number> = { ready: 0, progress: 0, blocked: 0 };
  const status = new Map<number, Status | 'done'>();
  for (const it of snap.items) {
    if (it.state_category === 'removed' || !visible(it.id)) continue;
    if (it.state_category === 'completed') {
      status.set(it.id, 'done');
      continue;
    }
    const k: Status =
      isBlocked(it, profile) || waiting.has(it.id) ? 'blocked' : isInProgress(it) ? 'progress' : 'ready';
    status.set(it.id, k);
    sum[k] += it.points ?? 0;
  }
  return { sum, status };
}

function changes(
  prev: HistorySnapshot,
  now: HistorySnapshot,
  profile: Profile,
  visible: (id: number) => boolean,
): Events {
  const before = classify(prev, profile, visible).status;
  const after = classify(now, profile, visible).status;
  const byId = new Map(now.items.map((i) => [i.id, i]));
  const mini = (id: number): Mini => {
    const it = byId.get(id);
    return { id, title: it?.title ?? `#${id}`, points: it?.points ?? 0 };
  };
  const out: Events = { completed: [], added: [], blocked: [] };
  for (const [id, st] of after) {
    const was = before.get(id);
    if (st === 'done' && was !== 'done') out.completed.push(mini(id));
    if (was === undefined) out.added.push(mini(id));
    if (st === 'blocked' && was !== undefined && was !== 'blocked' && was !== 'done') out.blocked.push(mini(id));
  }
  return out;
}

function note(host: HTMLElement, text: string): PaceChartView {
  const p = h('p', { class: 'sprint-muted pace-note' }, text);
  host.append(p);
  return { destroy: () => p.remove() };
}

function dayLabel(d: Date): string {
  return `${WEEKDAYS[d.getDay()] ?? ''} ${d.getDate()} ${MONTHS[d.getMonth()] ?? ''}`;
}

export const burndown: PaceChart = {
  id: 'sprint-burndown',
  title: 'Sprint burndown',
  wide: true,
  render(host, ctx) {
    if (!ctx.usePoints) return note(host, 'The burndown needs story points; this profile has no points field.');
    const col = ctx.view.model.columns[ctx.sprint];
    const bounds = col?.path ? dayBoundaries(columnStart(col), columnEnd(col)) : null;
    if (!col?.path || !bounds) return note(host, 'The burndown needs a sprint with start and finish dates.');
    if (bounds.length - 1 > MAX_DAYS) return note(host, 'This sprint is too long for the burndown.');
    host.classList.add('burndown');
    let dead = false;
    let chart: ChartHandle | null = null;
    let detail: HTMLElement | null = null;
    let state: HTMLElement | null = h(
      'p',
      { class: 'burndown-state sprint-muted', role: 'status' },
      'Loading history…',
    );
    host.append(state);

    void ctx.history({ instants: bounds.map(canonical), iteration: col.path }).then((res) => {
      if (dead) return;
      state?.remove();
      state = null;
      if (isAppError(res)) {
        state = h(
          'p',
          { class: 'burndown-state sprint-muted', role: 'status' },
          `Could not load the history: ${res.message}`,
        );
        host.append(state);
        return;
      }
      chart = mountBurndown(host, ctx, bounds, res.snapshots, (el) => {
        detail?.remove();
        detail = el;
        if (el) host.append(el);
      });
    });

    return {
      destroy() {
        dead = true;
        chart?.destroy();
        state?.remove();
        detail?.remove();
      },
    };
  },
};

function mountBurndown(
  host: HTMLElement,
  ctx: PaceContext,
  bounds: readonly Date[],
  snaps: readonly HistorySnapshot[],
  setDetail: (el: HTMLElement | null) => void,
): ChartHandle {
  const { profile } = ctx.view;
  const fmt = formatNumber;
  const bySnap = new Map(snaps.map((x) => [x.instant, x]));
  const days = bounds.length - 1;
  const points: Point[] = bounds.map((b, index) => {
    const snap = bySnap.get(canonical(b));
    const prevAt = bounds[index - 1];
    const prev = prevAt ? bySnap.get(canonical(prevAt)) : undefined;
    return {
      index,
      label: index === 0 ? 'Start' : dayLabel(prevAt ?? b),
      remaining: snap ? classify(snap, profile, ctx.visible).sum : null,
      events: snap && prev ? changes(prev, snap, profile, ctx.visible) : null,
    };
  });
  const reached = points.filter((p) => p.remaining !== null);
  const total = (p: Point): number =>
    p.remaining ? p.remaining.ready + p.remaining.progress + p.remaining.blocked : 0;
  const first = points[0];
  const start = first ? total(first) : 0;
  const ideal = (i: number): number => start * (1 - i / days);
  const peak = Math.max(1, start, ...reached.map(total));
  let picked: number | null = null;

  const pts = (n: number): string => `${fmt(n)} pts`;
  const tip = (p: Point): Tip => ({
    title: p.index === 0 ? 'Sprint start' : `End of ${p.label}`,
    rows: [
      { label: 'Ready', value: pts(p.remaining?.ready ?? 0), color: READY },
      { label: 'In progress', value: pts(p.remaining?.progress ?? 0), color: PROGRESS },
      { label: 'Blocked or waiting', value: pts(p.remaining?.blocked ?? 0), color: BLOCKED },
      { label: 'Ideal', value: pts(ideal(p.index)) },
    ],
  });

  function showDay(p: Point): void {
    picked = p.index;
    chart.redraw();
    const ev = p.events;
    const group = (title: string, list: readonly Mini[]): HTMLElement | null =>
      list.length === 0
        ? null
        : h(
            'div',
            { class: 'burndown-day-group' },
            h('h5', {}, `${title} (${list.length})`),
            h(
              'ul',
              { class: 'burndown-day-list' },
              ...list.map((m) => {
                const card = h(
                  'button',
                  { type: 'button', class: 'burndown-card', title: 'Select this card' },
                  h('span', { class: 'burndown-card-id' }, `#${m.id}`),
                  h('span', { class: 'burndown-card-title' }, m.title),
                  h('span', { class: 'burndown-card-pts' }, pts(m.points)),
                );
                const open = h(
                  'button',
                  { type: 'button', class: 'burndown-open', title: 'Open on the server' },
                  'Open ↗',
                );
                card.addEventListener('click', () => ctx.actions.select(m.id));
                open.addEventListener('click', () => ctx.actions.openItem(m.id));
                return h('li', { class: 'burndown-day-item' }, card, open);
              }),
            ),
          );
    const groups = [
      group('Completed', ev?.completed ?? []),
      group('Added to the sprint', ev?.added ?? []),
      group('Became blocked or waiting', ev?.blocked ?? []),
    ].filter((g): g is HTMLElement => g !== null);
    const close = h('button', { type: 'button', class: 'burndown-day-close', 'aria-label': 'Close the list' }, '×');
    close.addEventListener('click', () => {
      picked = null;
      setDetail(null);
      chart.redraw();
    });
    setDetail(
      h(
        'div',
        { class: 'burndown-day', role: 'region', 'aria-label': `Changes on ${p.label}` },
        h('p', { class: 'burndown-day-head' }, p.label, close),
        ...(groups.length > 0
          ? groups
          : [
              h(
                'p',
                { class: 'sprint-muted pace-note' },
                'Nothing completed, added or newly blocked or waiting this day.',
              ),
            ]),
      ),
    );
  }

  const chart: ChartHandle = mountChart(host, {
    summary:
      `Story points remaining in the sprint at its start and at the end of each of its ${days} days, ` +
      'split into ready, in progress and blocked or waiting, against the ideal line down to zero. ' +
      'Select a day to list what was completed, added or became blocked or waiting.',
    height: 260,
    legend: [
      { label: 'Ready', color: READY },
      { label: 'In progress', color: PROGRESS },
      { label: 'Blocked or waiting', color: BLOCKED },
      { label: 'Ideal', color: IDEAL, kind: 'dashed' },
    ],
    table: {
      caption: 'Story points remaining per day',
      columns: ['Day', 'Ready', 'In progress', 'Blocked or waiting', 'Remaining', 'Ideal'],
      rows: points.map((p) =>
        p.remaining
          ? [
              p.label,
              fmt(p.remaining.ready),
              fmt(p.remaining.progress),
              fmt(p.remaining.blocked),
              fmt(total(p)),
              fmt(ideal(p.index)),
            ]
          : [p.label, '–', '–', '–', '–', fmt(ideal(p.index))],
      ),
    },
    draw({ g, width, height, tooltip }) {
      const y = linearScale(peak, height);
      const x = scaleLinear().domain([0, days]).range([0, width]);
      const step = width / days;
      axisLeft(g, y, width, { unit: 'pts' });
      const every = Math.max(1, Math.ceil(46 / Math.max(1, step)));
      axisBottom(g, x, height, {
        tickValues: points.filter((p) => p.index % every === 0 || p.index === days).map((p) => p.index),
        format: (v) =>
          v === 0
            ? 'Start'
            : `${(bounds[v - 1] as Date).getDate()} ${MONTHS[(bounds[v - 1] as Date).getMonth()] ?? ''}`,
      });
      const xs = reached.map((p) => x(p.index));
      const series = [
        { color: READY, values: reached.map((p) => p.remaining?.ready ?? 0) },
        { color: PROGRESS, values: reached.map((p) => p.remaining?.progress ?? 0) },
        { color: BLOCKED, values: reached.map((p) => p.remaining?.blocked ?? 0) },
      ];
      drawStackedArea(g, xs, series, y);
      // The top edge of each layer, so the layers read in both themes.
      let acc = reached.map(() => 0);
      for (const k of series) {
        acc = acc.map((v, i) => v + (k.values[i] ?? 0));
        // Only where the layer has points, so an empty layer leaves no line over the one below.
        const top = acc.map((v, i) => ({ x: xs[i] ?? 0, y: y(v) }));
        for (let i = 0; i + 1 < top.length; i++) {
          if ((k.values[i] ?? 0) > 0 || (k.values[i + 1] ?? 0) > 0) {
            drawLine(g, [top[i] as XY, top[i + 1] as XY], { color: k.color, width: 1.5 });
          }
        }
      }
      drawLine(
        g,
        [
          { x: 0, y: y(start) },
          { x: width, y: y(0) },
        ],
        { color: IDEAL, dashed: true, width: 1.25 },
      );
      if (picked !== null) {
        g.append(s('line', { class: 'burndown-pick', x1: x(picked), x2: x(picked), y1: 0, y2: height }));
      }
      // One focusable column per reached boundary, over the plot.
      for (const p of reached) {
        const x0 = Math.max(0, x(p.index) - step / 2);
        const x1 = Math.min(width, x(p.index) + step / 2);
        const r = s('rect', { class: 'burndown-hit', x: x0, y: 0, width: x1 - x0, height });
        g.append(r);
        const can = p.events !== null;
        const r0 = p.remaining;
        tooltip.bind(r, tip(p), {
          onActivate: can ? () => showDay(p) : undefined,
          label: `${p.label}: ${fmt(r0?.ready ?? 0)} ready, ${fmt(r0?.progress ?? 0)} in progress, ${fmt(r0?.blocked ?? 0)} blocked or waiting points remaining.${can ? ' List what changed.' : ''}`,
        });
        if (!can) r.style.cursor = 'default';
      }
    },
  });
  return chart;
}
