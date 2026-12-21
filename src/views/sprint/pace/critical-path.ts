import type { WorkItem } from '../../../api/generated/WorkItem';
import { criticalPath as computeCriticalPath } from '../../../domain/pace/criticalPath';
import { plural } from '../../../domain/pace/stats';
import { h } from '../../shared/dom';
import { axisBottom } from '../../shared/chart/legacy/axes';
import { mountChart } from '../../shared/chart/legacy/frame';
import { formatNumber, linearScale, truncate } from '../../shared/chart/layout';
import { s } from '../../shared/chart/svg';
import type { Tip } from '../../shared/chart/legacy/tooltip';
import { paceInput, type PaceChart } from './types';

const OPEN = 'var(--accent)';
const LATE = 'var(--behind)';
const CAPACITY = 'var(--s-completed)';
/** About how wide a label character is (12px caption), in px. */
const CHAR = 7.2;

function note(host: HTMLElement, text: string): { destroy(): void } {
  const p = h('p', { class: 'sprint-muted pace-note' }, text);
  host.append(p);
  return { destroy: () => p.remove() };
}

export const criticalPath: PaceChart = {
  id: 'critical-path',
  title: 'Critical path',
  wide: true,
  render(host, ctx) {
    const cp = computeCriticalPath(paceInput(ctx));
    if ('note' in cp) return note(host, cp.note);
    const { chain, points, inDays, day, unit, estimate, sizes, total, left, capacity, perDay } = cp;
    const { verdict, label, reason, late } = cp;
    const { calendar } = ctx.view;
    const fmt = formatNumber;

    const status = h(
      'p',
      { class: `pace-verdict pace-verdict-${verdict}` },
      h('strong', { class: 'chip pace-verdict-label' }, label),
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
      width: ctx.headless?.width,
      exportProject: ctx.view.projectName,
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

        // The chain: its items end to end. A label that fits whole goes inside its bar; the others go
        // above it (see below), never cut to a bare "#93 N…" inside a bar too short for it.
        const above: { x: number; text: string }[] = [];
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
          // Inside when the id and the whole title fit (about 6.5 px a character); else above the bar.
          const text = `#${it.id} ${it.title}`;
          const from = x(sum) + 6;
          if (from + text.length * CHAR <= x(sum) + w - 4) {
            g.append(
              s(
                'text',
                { class: 'chart-bar-label chart-bar-label-on', x: from, y: chainY + rowH / 2, dy: '0.32em' },
                text,
              ),
            );
          } else above.push({ x: x(sum), text });
          sum += n;
        });
        // Labels above their bars, left-aligned on them: each as long as the room before the next one
        // (the title cut short, the id kept); left out when not even the id fits. The tooltip and the
        // table have every title in full.
        above.forEach((a, i) => {
          const next = above[i + 1]?.x ?? width + 8;
          const room = Math.floor((next - a.x - 8) / CHAR);
          const id = a.text.slice(0, a.text.indexOf(' '));
          if (room < id.length) return;
          g.append(
            s(
              'text',
              { class: 'chart-bar-label chart-chain-above', x: a.x, y: chainY - 5 },
              room >= a.text.length ? a.text : room <= id.length + 2 ? id : truncate(a.text, room),
            ),
          );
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
