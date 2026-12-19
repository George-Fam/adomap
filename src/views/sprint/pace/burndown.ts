import { scaleLinear } from 'd3-scale';
import '../../../styles/burndown.css';
import { isAppError } from '../../../api/client';
import type { HistoryItem } from '../../../api/generated/HistoryItem';
import type { HistorySnapshot } from '../../../api/generated/HistorySnapshot';
import type { Profile } from '../../../api/generated/Profile';
import { idealShares, workingAxis, workingFlags } from '../../../domain/calendar';
import { calendarDays, columnEnd, columnStart, time } from '../../../domain/sprints';
import { isBlocked, isDone, isInProgress } from '../../../domain/workspace';
import { axisBottom, axisLeft } from '../../shared/chart/axes';
import { mountChart, type ChartHandle } from '../../shared/chart/frame';
import { formatNumber, linearScale } from '../../shared/chart/layout';
import { drawLine, drawStackedArea, type Point as XY } from '../../shared/chart/marks';
import { s } from '../../shared/chart/svg';
import type { Tip } from '../../shared/chart/tooltip';
import { h } from '../../shared/dom';
import { plural } from '../../shared/format';
import type { PaceChart, PaceChartView, PaceContext } from './types';

/** The history request takes at most 60 instants: the start of the sprint and the end of each day. */
const MAX_DAYS = 59;

const READY = 'var(--s-proposed)';
const PROGRESS = 'var(--s-in_progress)';
const BLOCKED = 'var(--crit)';
const IDEAL = 'var(--fg)';
/** The shade of a non-working day; `.burndown-off` in burndown.css uses the same. */
const OFF = 'color-mix(in srgb, var(--muted) 22%, transparent)';

/** "Working days only" is on; kept for the session, like the Pace panel's open state. */
let workingOnly = false;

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

/**
 * One point of the chart: the start of the sprint (`x` 0) or the end of a day. With "all days",
 * every day; with "working days only", the working days, each ending where the next starts.
 */
interface Point {
  /** Position on the axis (0 to the last point). */
  x: number;
  /** The day boundary whose snapshot it shows (an index into the boundaries). */
  boundary: number;
  /** "Start", or the day it ends. */
  label: string;
  /** The day it ends; null for the start. */
  day: Date | null;
  /** The tooltip's and the day list's title. */
  title: string;
  /** All days: the day it ends is not a working day. */
  off: boolean;
  /** Working days only: non-working days folded into it (those right after its day). */
  folded: number;
  /**
   * The day is not over (all days), or the next working day has not started (working days only), so
   * the point shows the snapshot as of now instead of waiting for it ("so far").
   */
  sofar: boolean;
  /** Null while the boundary is not reached yet. */
  remaining: Record<Status, number> | null;
  events: Events | null;
  /** Share of the start the ideal line has left here. */
  ideal: number;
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
    const setDetail = (el: HTMLElement | null): void => {
      detail?.remove();
      detail = el;
      if (el) host.append(el);
    };

    // The history request's "now": the view's as-of time. Boundaries after it are not fetched (the host
    // would list them as future); "now" itself is, for the working day still running.
    const nowMs = time(ctx.view.asOf) ?? Date.now();
    const nowInstant = canonical(new Date(nowMs));
    const past = bounds.filter((b) => b.getTime() <= nowMs).map(canonical);
    const instants = past.length < bounds.length ? [...past, nowInstant] : past;

    void ctx.history({ instants, iteration: col.path }).then((res) => {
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
      const { calendar } = ctx.view;
      const working = workingFlags(calendar, bounds);
      // The switch only when it changes something: some days are working days, some are not.
      const switchable = working.some(Boolean) && working.some((w) => !w);
      const mount = (focus: boolean): void => {
        const table = host.querySelector('.chart-toggle[aria-controls]')?.getAttribute('aria-pressed') === 'true';
        chart?.destroy();
        setDetail(null);
        const only = switchable && workingOnly;
        const controls: HTMLElement[] = [];
        if (!calendar) {
          controls.push(
            h('span', { class: 'sprint-muted burndown-calendar' }, 'No team working days: every day counts'),
          );
        } else if (switchable) {
          const toggle = h(
            'button',
            {
              type: 'button',
              class: 'chart-toggle burndown-days',
              'aria-pressed': String(only),
              title: only ? 'Show every day of the sprint' : 'Take the non-working days out of the axis',
            },
            'Working days only',
          );
          toggle.addEventListener('click', () => {
            workingOnly = !workingOnly;
            mount(true);
          });
          controls.push(toggle);
        }
        chart = mountBurndown(host, ctx, bounds, res.snapshots, setDetail, {
          working,
          only,
          controls,
          nowMs,
          nowInstant,
        });
        if (table) host.querySelector<HTMLButtonElement>('.chart-toggle[aria-controls]')?.click();
        if (focus) host.querySelector<HTMLButtonElement>('.burndown-days')?.focus();
      };
      mount(false);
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

/** The points of the chosen view (see `Point`). */
function burndownPoints(
  bounds: readonly Date[],
  working: readonly boolean[],
  only: boolean,
  nowMs: number,
  remainingAt: (boundary: number, sofar: boolean) => Record<Status, number> | null,
  eventsBetween: (from: number, to: number, sofar: boolean) => Events | null,
): Point[] {
  const axis = only ? workingAxis(working) : null;
  const base = (x: number, boundary: number, prev: number | null, sofar = false) => ({
    x,
    boundary,
    sofar,
    remaining: remainingAt(boundary, sofar),
    events: prev === null ? null : eventsBetween(prev, boundary, sofar),
  });
  if (!axis) {
    const shares = idealShares(working);
    return bounds.map((_, i) => {
      const day = i === 0 ? null : (bounds[i - 1] as Date);
      const off = day !== null && working[i - 1] === false;
      const label = day ? dayLabel(day) : 'Start';
      // Today, working day or not: show it as of now.
      const sofar = day !== null && day.getTime() <= nowMs && (bounds[i] as Date).getTime() > nowMs;
      return {
        ...base(i, i, i === 0 ? null : i - 1, sofar),
        label,
        day,
        title: day
          ? `End of ${label}${off ? ' (non-working day)' : ''}${sofar ? ', so far (day not over)' : ''}`
          : 'Sprint start',
        off,
        folded: 0,
        ideal: shares[i] ?? 0,
      };
    });
  }
  const total = axis.ends.length;
  const first = bounds[axis.start] as Date;
  const out: Point[] = [
    {
      ...base(0, axis.start, null),
      label: 'Start',
      day: null,
      title:
        axis.start === 0
          ? 'Sprint start'
          : `Start of ${dayLabel(first)}, after ${plural(axis.start, 'non-working day')}`,
      off: false,
      folded: 0,
      ideal: 1,
    },
  ];
  axis.ends.forEach((e, n) => {
    const day = bounds[e.day] as Date;
    const label = dayLabel(day);
    const folded = e.boundary - e.day - 1;
    // The next working day has not started, but this one has: show it as of now.
    const sofar = (bounds[e.boundary] as Date).getTime() > nowMs && (bounds[e.day] as Date).getTime() <= nowMs;
    const wait = sofar
      ? `, so far (${nowMs < (bounds[e.day + 1] as Date).getTime() ? 'day' : 'days off'} not over)`
      : '';
    out.push({
      ...base(n + 1, e.boundary, out[n]?.boundary ?? axis.start, sofar),
      label,
      day,
      title: `End of ${label}${wait}${folded > 0 ? `, with the ${plural(folded, 'non-working day')} after it` : ''}`,
      off: false,
      folded,
      ideal: 1 - (n + 1) / total,
    });
  });
  return out;
}

function mountBurndown(
  host: HTMLElement,
  ctx: PaceContext,
  bounds: readonly Date[],
  snaps: readonly HistorySnapshot[],
  setDetail: (el: HTMLElement | null) => void,
  view: {
    working: readonly boolean[];
    only: boolean;
    controls: readonly HTMLElement[];
    nowMs: number;
    nowInstant: string;
  },
): ChartHandle {
  const { profile } = ctx.view;
  const fmt = formatNumber;
  const bySnap = new Map(snaps.map((x) => [x.instant, x]));
  const snapAt = (b: number): HistorySnapshot | undefined => {
    const at = bounds[b];
    return at ? bySnap.get(canonical(at)) : undefined;
  };
  const points = burndownPoints(
    bounds,
    view.working,
    view.only,
    view.nowMs,
    (b, sofar) => {
      const snap = sofar ? bySnap.get(view.nowInstant) : snapAt(b);
      return snap ? classify(snap, profile, ctx.visible).sum : null;
    },
    (from, to, sofar) => {
      const prev = snapAt(from);
      const now = sofar ? bySnap.get(view.nowInstant) : snapAt(to);
      return prev && now ? changes(prev, now, profile, ctx.visible) : null;
    },
  );
  const last = points.length - 1;
  const offDays = view.working.filter((w) => !w).length;
  const shaded = !view.only && offDays > 0 && offDays < view.working.length;
  const reached = points.filter((p) => p.remaining !== null);
  const total = (p: Point): number =>
    p.remaining ? p.remaining.ready + p.remaining.progress + p.remaining.blocked : 0;
  const first = points[0];
  const start = first ? total(first) : 0;
  const ideal = (p: Point): number => start * p.ideal;
  const peak = Math.max(1, start, ...reached.map(total));
  let picked: number | null = null;

  const pts = (n: number): string => `${fmt(n)} pts`;
  const tip = (p: Point): Tip => ({
    title: p.title,
    rows: [
      { label: 'Ready', value: pts(p.remaining?.ready ?? 0), color: READY },
      { label: 'In progress', value: pts(p.remaining?.progress ?? 0), color: PROGRESS },
      { label: 'Blocked or waiting', value: pts(p.remaining?.blocked ?? 0), color: BLOCKED },
      { label: 'Ideal', value: pts(ideal(p)) },
    ],
  });
  const rowLabel = (p: Point): string => {
    const base = p.off ? `${p.label} (non-working)` : p.folded > 0 ? `${p.label} (+${p.folded} non-working)` : p.label;
    return p.sofar ? `${base} (so far)` : base;
  };
  const running = points.some((p) => p.sofar && p.remaining !== null);

  function showDay(p: Point): void {
    picked = p.x;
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
    const span = p.folded > 0 ? 'these days' : 'this day';
    setDetail(
      h(
        'div',
        { class: 'burndown-day', role: 'region', 'aria-label': `Changes on ${p.label}` },
        h('p', { class: 'burndown-day-head' }, p.title, close),
        ...(groups.length > 0
          ? groups
          : [
              h(
                'p',
                { class: 'sprint-muted pace-note' },
                `Nothing completed, added or newly blocked or waiting ${span}.`,
              ),
            ]),
      ),
    );
  }

  const split = 'split into ready, in progress and blocked or waiting';
  const summary = view.only
    ? `Story points remaining at the start of the sprint's first working day and at the end of each of its ${last} ` +
      `working days, ${split}, against the ideal line down to zero. Non-working days are left out: what changed on ` +
      'one counts at the end of the working day before it, where the next working day starts.'
    : `Story points remaining in the sprint at its start and at the end of each of its ${last} days, ${split}, ` +
      `against the ideal line down to zero${shaded ? ', which goes down on working days only; non-working days are shaded' : ''}.`;
  const chart: ChartHandle = mountChart(host, {
    summary: `${summary}${running ? ` The last point is as of now, as ${view.only ? 'the next working day has not started' : 'today is not over'}.` : ''} Select a day to list what was completed, added or became blocked or waiting.`,
    height: 260,
    legend: [
      { label: 'Ready', color: READY },
      { label: 'In progress', color: PROGRESS },
      { label: 'Blocked or waiting', color: BLOCKED },
      { label: 'Ideal', color: IDEAL, kind: 'dashed' },
      ...(shaded ? [{ label: 'Non-working day', color: OFF }] : []),
      ...(running ? [{ label: 'So far (dashed edge)', color: 'var(--muted)', kind: 'dashed' as const }] : []),
    ],
    controls: view.controls,
    table: {
      caption: view.only ? 'Story points remaining per working day' : 'Story points remaining per day',
      columns: ['Day', 'Ready', 'In progress', 'Blocked or waiting', 'Remaining', 'Ideal'],
      rows: points.map((p) =>
        p.remaining
          ? [
              rowLabel(p),
              fmt(p.remaining.ready),
              fmt(p.remaining.progress),
              fmt(p.remaining.blocked),
              fmt(total(p)),
              fmt(ideal(p)),
            ]
          : [rowLabel(p), '–', '–', '–', '–', fmt(ideal(p))],
      ),
    },
    draw({ g, width, height, tooltip }) {
      const y = linearScale(peak, height);
      const x = scaleLinear().domain([0, last]).range([0, width]);
      const step = width / last;
      // Behind everything: one light band per non-working day.
      if (shaded) {
        for (const p of points) {
          if (p.off) g.append(s('rect', { class: 'burndown-off', x: x(p.x - 1), y: 0, width: step, height }));
        }
      }
      axisLeft(g, y, width, { unit: 'pts' });
      const every = Math.max(1, Math.ceil(46 / Math.max(1, step)));
      axisBottom(g, x, height, {
        tickValues: points.filter((p) => p.x % every === 0 || p.x === last).map((p) => p.x),
        format: (v) => {
          const day = points[v]?.day;
          return day ? `${day.getDate()} ${MONTHS[day.getMonth()] ?? ''}` : 'Start';
        },
      });
      const xs = reached.map((p) => x(p.x));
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
            // The segment to a "so far" point is dashed, as the running sprint is in the velocity chart.
            const dashed = reached[i + 1]?.sofar === true;
            drawLine(g, [top[i] as XY, top[i + 1] as XY], { color: k.color, width: 1.5, dashed });
          }
        }
      }
      // Flat over non-working days (all days), straight over working days (working days only).
      drawLine(
        g,
        points.map((p) => ({ x: x(p.x), y: y(ideal(p)) })),
        { color: IDEAL, dashed: true, width: 1.25 },
      );
      if (picked !== null) {
        g.append(s('line', { class: 'burndown-pick', x1: x(picked), x2: x(picked), y1: 0, y2: height }));
      }
      // One focusable column per reached point, over the plot.
      for (const p of reached) {
        const x0 = Math.max(0, x(p.x) - step / 2);
        const x1 = Math.min(width, x(p.x) + step / 2);
        const r = s('rect', { class: 'burndown-hit', x: x0, y: 0, width: x1 - x0, height });
        g.append(r);
        const can = p.events !== null;
        const r0 = p.remaining;
        tooltip.bind(r, tip(p), {
          onActivate: can ? () => showDay(p) : undefined,
          label: `${p.title}: ${fmt(r0?.ready ?? 0)} ready, ${fmt(r0?.progress ?? 0)} in progress, ${fmt(r0?.blocked ?? 0)} blocked or waiting points remaining.${can ? ' List what changed.' : ''}`,
        });
        if (!can) r.style.cursor = 'default';
      }
    },
  });
  return chart;
}
