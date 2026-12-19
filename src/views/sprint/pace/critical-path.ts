import type { TeamCalendar } from '../../../api/generated/TeamCalendar';
import type { WorkItem } from '../../../api/generated/WorkItem';
import { workingDaysBetween } from '../../../domain/calendar';
import { calendarDays, columnEnd, columnStart, time } from '../../../domain/sprints';
import { isDone, isInProgress, isLate } from '../../../domain/workspace';
import { h } from '../../shared/dom';
import { axisBottom } from '../../shared/chart/axes';
import { mountChart } from '../../shared/chart/frame';
import { formatNumber, linearScale, truncate } from '../../shared/chart/layout';
import { s } from '../../shared/chart/svg';
import type { Tip } from '../../shared/chart/tooltip';
import { recentAverage, sprintIndices, summarize, velocities, type Summary } from '../model';
import { medianCycleTime } from './cycle-time';
import type { PaceChart } from './types';

const OPEN = 'var(--accent)';
const LATE = 'var(--crit)';
const CAPACITY = 'var(--s-completed)';

/** At or below this share of the capacity the chain is on track; above it, at risk; above 1, late. */
const SLACK = 0.8;

type Verdict = 'on-track' | 'at-risk' | 'late';

interface Best {
  points: number;
  length: number;
  next: number | null;
}

/**
 * The chain with the most remaining points among `items` (ties: more items), following the
 * workspace's dependency links (`after`: successors by id). Links to items not in `items` do not
 * count. Items on a cycle are walked once. The chain comes in dependency order.
 */
export function longestChain(items: readonly WorkItem[], after: ReadonlyMap<number, readonly number[]>): WorkItem[] {
  const byId = new Map(items.map((it) => [it.id, it]));
  const best = new Map<number, Best>();
  const visiting = new Set<number>();
  const better = (a: Best, b: Best | undefined): boolean =>
    !b || a.points > b.points || (a.points === b.points && a.length > b.length);
  /** Best chain starting at `id`. */
  function from(id: number): Best {
    const known = best.get(id);
    if (known) return known;
    visiting.add(id);
    const own = byId.get(id)?.points ?? 0;
    let top: Best = { points: own, length: 1, next: null };
    for (const n of after.get(id) ?? []) {
      if (!byId.has(n) || visiting.has(n)) continue;
      const t = from(n);
      const cand: Best = { points: own + t.points, length: 1 + t.length, next: n };
      if (better(cand, top)) top = cand;
    }
    visiting.delete(id);
    best.set(id, top);
    return top;
  }
  let start: number | null = null;
  for (const id of byId.keys()) {
    const t = from(id);
    if (better(t, start === null ? undefined : best.get(start))) start = id;
  }
  const out: WorkItem[] = [];
  for (let id = start; id !== null; id = best.get(id)?.next ?? null) {
    const it = byId.get(id);
    if (it) out.push(it);
  }
  return out;
}

function note(host: HTMLElement, text: string): { destroy(): void } {
  const p = h('p', { class: 'sprint-muted pace-note' }, text);
  host.append(p);
  return { destroy: () => p.remove() };
}

const plural = (n: number, word: string): string => `${formatNumber(n)} ${word}${n === 1 ? '' : 's'}`;

/**
 * Days each item of an ordered chain takes, one after the other: the team's median cycle time
 * (at least 1 day) for an open item, and for an item in progress what is left of it (the median
 * minus the days since it was activated, at least 1 day). `now`: the as-of time in ms. With a team
 * calendar the median and the days since are in working days (as `medianCycleTime` gives them).
 */
export function sequentialDays(
  chain: readonly WorkItem[],
  median: number,
  now: number | null,
  calendar: TeamCalendar | null = null,
): number[] {
  const whole = Math.max(1, median);
  return chain.map((it) => {
    const since = time(it.activated);
    if (!isInProgress(it) || since === null || now === null) return whole;
    return Math.max(
      1,
      median - Math.max(0, calendar ? workingDaysBetween(calendar, since, now) : calendarDays(since, now)),
    );
  });
}

export const criticalPath: PaceChart = {
  id: 'critical-path',
  title: 'Critical path',
  wide: true,
  render(host, ctx) {
    if (!ctx.usePoints) return note(host, 'Critical path needs story points; this profile has no points field.');
    const { model, profile, asOf } = ctx.view;
    const col = model.columns[ctx.sprint];
    const open = model.groups
      .flatMap((g) => g.cells[ctx.sprint] ?? [])
      .filter((it) => ctx.visible(it.id) && !isDone(it));
    const chain = longestChain(open, ctx.view.links.after);
    if (chain.length < 2) {
      return note(
        host,
        open.length === 0
          ? 'No open items in this sprint.'
          : 'No dependency chain among the open items of this sprint (a chain needs at least two linked items).',
      );
    }
    const points = chain.reduce((a, it) => a + (it.points ?? 0), 0);
    if (points <= 0) return note(host, 'The items of the longest chain have no story points yet.');

    const start = col ? columnStart(col) : null;
    const end = col ? columnEnd(col) : null;
    const now = time(asOf);
    // With the team's working days, only those count, as the estimates are in days of work.
    const { calendar } = ctx.view;
    const days = (from: number, to: number): number =>
      calendar ? workingDaysBetween(calendar, from, to) : calendarDays(from, to);
    const day = calendar ? 'working day' : 'day';
    const length = start !== null && end !== null ? days(start, end) : 0;
    const left =
      start !== null && end !== null && now !== null
        ? Math.max(0, Math.min(length, days(Math.max(now, start), end)))
        : null;
    const fmt = formatNumber;
    if (left === null || length <= 0) {
      return note(
        host,
        `The longest chain holds ${fmt(points)} pts in ${plural(chain.length, 'item')}, but there is no sprint ` +
          'end to compare it with: this sprint needs dates.',
      );
    }

    // Sequential estimate: the chain is done in order, so each item takes the team's median
    // cycle time. Without cycle times (date fields, finished items), the team's points per day.
    const median = medianCycleTime(ctx);
    const inDays = median !== null;
    const unit = inDays ? `${day}s` : 'pts';
    const estimate = median ? sequentialDays(chain, median.days, now, calendar) : [];
    const sizes = chain.map((it, k) => (inDays ? (estimate[k] ?? 0) : (it.points ?? 0)));
    const total = sizes.reduce((a, n) => a + n, 0);
    let perDay = 0;
    let capacity = left;
    let sprintsUsed = 0;
    if (!inDays) {
      // Pace: the mean of up to 3 finished sprints before this one, spread over this sprint's days.
      const perSprint = new Map<number, Summary>();
      for (const i of sprintIndices(model.columns)) {
        const items = model.groups.flatMap((g) => g.cells[i] ?? []).filter((it) => ctx.visible(it.id));
        perSprint.set(i, summarize(items, model.columns[i]?.finish ?? null, profile));
      }
      const before = velocities(model.columns, perSprint, asOf, ctx.sprint, true)
        .filter((v) => v.index < ctx.sprint)
        .map((v) => v.value);
      const average = recentAverage(before);
      sprintsUsed = Math.min(3, before.length);
      if (average === null) {
        return note(
          host,
          `The longest chain holds ${fmt(points)} pts in ${plural(chain.length, 'item')}, but there is no pace to ` +
            'compare it with: that needs finished items with activated and closed dates, or finished sprints before this one.',
        );
      }
      perDay = average / length;
      capacity = perDay * left;
    }
    const ratio = capacity > 0 ? total / capacity : Infinity;
    const verdict: Verdict = ratio <= SLACK ? 'on-track' : ratio <= 1 ? 'at-risk' : 'late';
    const label = { 'on-track': 'On track', 'at-risk': 'At risk', late: 'Late' }[verdict];
    let reason: string;
    if (left === 0) {
      reason = `the sprint is over and ${plural(chain.length, 'item')} of the chain ${chain.length === 1 ? 'is' : 'are'} still open`;
    } else if (median) {
      reason =
        `${plural(chain.length, 'item')} in sequence need about ${plural(total, day)} ` +
        `(median cycle time ${plural(median.days, day)}); ${plural(left, day)} left`;
    } else {
      reason =
        `no cycle time to estimate with (it needs finished items with activated and closed dates), so by pace: ` +
        `${fmt(total)} pts left on a chain of ${plural(chain.length, 'item')}, against ${fmt(capacity)} pts of pace in ` +
        `${plural(left, day)} (${fmt(perDay)} pts/${day}, average of the last ${sprintsUsed} sprints)`;
    }
    const late = new Set(chain.filter((it) => isLate(it, asOf)).map((it) => it.id));

    const status = h(
      'p',
      { class: `pace-verdict pace-verdict-${verdict}` },
      h('strong', { class: 'pace-verdict-label' }, label),
      ` ${reason}.`,
    );
    host.append(status);

    const amount = (n: number): string => `${fmt(n)} ${unit}`;
    const tip = (it: WorkItem, k: number, from: number): Tip => ({
      title: `#${it.id} ${it.title}`,
      rows: [
        { label: 'State', value: it.state },
        { label: 'Points', value: it.points === null ? 'not estimated' : `${fmt(it.points)} pts` },
        ...(inDays ? [{ label: 'Estimate', value: plural(estimate[k] ?? 0, day) }] : []),
        { label: 'Chain so far', value: `${fmt(from + (sizes[k] ?? 0))} of ${amount(total)}` },
        ...(late.has(it.id) ? [{ label: 'Target date', value: 'passed', color: LATE }] : []),
      ],
    });

    const chart = mountChart(host, {
      summary:
        `The longest open dependency chain of the sprint: ${plural(chain.length, 'item')}, ` +
        (inDays
          ? `about ${plural(total, day)} in sequence, against ${plural(left, day)} left.`
          : `${fmt(points)} points, against ${fmt(capacity)} points of pace in the ${plural(left, day)} left.`) +
        ` ${label}. Select an item to open it.`,
      height: 150,
      margin: { left: 56 },
      legend: [
        { label: `Open item of the chain (width = ${inDays ? `estimated ${day}s` : 'points'})`, color: OPEN },
        ...(late.size > 0 ? [{ label: 'Past its target date', color: LATE }] : []),
        inDays
          ? {
              label: `${calendar ? 'Working days' : 'Days'} left in the sprint (${fmt(left)})`,
              color: CAPACITY,
              kind: 'outline' as const,
            }
          : {
              label: `Pace until the sprint ends (${fmt(perDay)} pts/${day})`,
              color: CAPACITY,
              kind: 'outline' as const,
            },
      ],
      table: {
        caption: `Open items of the longest dependency chain, in order${inDays ? `, with the estimated ${day}s` : ''}`,
        columns: [
          'Order',
          'Item',
          'State',
          'Points',
          ...(inDays ? [`Estimated ${day}s`] : []),
          'Chain so far',
          'Target passed',
        ],
        rows: chain.map((it, i) => [
          String(i + 1),
          `#${it.id} ${it.title}`,
          it.state,
          it.points === null ? '' : fmt(it.points),
          ...(inDays ? [fmt(estimate[i] ?? 0)] : []),
          fmt(sizes.slice(0, i + 1).reduce((a, n) => a + n, 0)),
          late.has(it.id) ? 'yes' : '',
        ]),
      },
      draw({ g, width, height, tooltip }) {
        // A horizontal axis (days, or points): `linearScale` rounds the domain; its range is turned to run left to right.
        const x = linearScale(Math.max(total, capacity), width).range([0, width]);
        const rowH = Math.min(34, (height - 22) / 2);
        const chainY = 4;
        const capY = chainY + rowH + 12;
        for (const v of x.ticks(6)) {
          g.append(s('line', { class: 'chart-grid', x1: x(v), x2: x(v), y1: 0, y2: height }));
        }
        axisBottom(g, x, height, { ticks: 6 });
        g.append(s('text', { class: 'chart-unit', x: width, y: height + 28, 'text-anchor': 'end' }, unit));
        for (const [y, text] of [
          [chainY, 'Chain'],
          [capY, inDays ? 'Days left' : 'Pace'],
        ] as const) {
          g.append(
            s('text', { class: 'chart-tick', x: -8, y: y + rowH / 2, dy: '0.32em', 'text-anchor': 'end' }, text),
          );
        }

        // The days left (or the points the team usually finishes in them), one block per day.
        const block = inDays ? 1 : perDay;
        g.append(
          s('rect', {
            class: 'chart-capacity',
            x: 0,
            y: capY,
            width: Math.max(0, x(capacity)),
            height: rowH,
            rx: 2,
            stroke: CAPACITY,
            fill: CAPACITY,
          }),
        );
        if (x(block) >= 7) {
          for (let d = 1; d < left; d++) {
            g.append(
              s('line', { class: 'chart-day-mark', x1: x(block * d), x2: x(block * d), y1: capY, y2: capY + rowH }),
            );
          }
        }
        if (!inDays && x(capacity) > 120) {
          g.append(
            s(
              'text',
              { class: 'chart-bar-label', x: 8, y: capY + rowH / 2, dy: '0.32em' },
              `${plural(left, day)} × ${fmt(perDay)} pts`,
            ),
          );
        }

        // The chain: its items end to end.
        let sum = 0;
        chain.forEach((it, k) => {
          const n = sizes[k] ?? 0;
          const w = Math.max(3, x(sum + n) - x(sum));
          const isLateItem = late.has(it.id);
          const rect = s('rect', {
            class: isLateItem ? 'chart-bar chart-chain chart-chain-late' : 'chart-bar chart-chain',
            x: x(sum),
            y: chainY,
            width: Math.max(0, w - 1.5),
            height: rowH,
            rx: 2,
            fill: isLateItem ? LATE : OPEN,
          });
          g.append(rect);
          tooltip.bind(rect, tip(it, k, sum), {
            onActivate: () => ctx.actions.openItem(it.id),
            label:
              `#${it.id} ${it.title}, ${it.points === null ? 'no points' : `${fmt(it.points)} points`}, ` +
              `${inDays ? `${plural(n, day)} estimated, ` : ''}${it.state}` +
              `${isLateItem ? ', past its target date' : ''}. Open this item.`,
          });
          // The id and as much of the title as fits (about 6.5 px a character).
          const room = Math.floor((w - 10) / 6.5);
          if (room >= 3) {
            g.append(
              s(
                'text',
                { class: 'chart-bar-label chart-bar-label-on', x: x(sum) + 6, y: chainY + rowH / 2, dy: '0.32em' },
                truncate(`#${it.id} ${it.title}`, room),
              ),
            );
          }
          sum += n;
        });
        // The end of the days left (or of the pace) across both rows: what lies right of it does not fit.
        g.append(
          s('line', {
            class: 'chart-ref-line',
            x1: x(capacity),
            x2: x(capacity),
            y1: -4,
            y2: capY + rowH + 4,
            stroke: CAPACITY,
          }),
        );
      },
    });
    return {
      destroy() {
        chart.destroy();
        status.remove();
      },
    };
  },
};
