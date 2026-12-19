import { velocityData, type VelocityEntry as Entry } from '../../../domain/pace/velocity';
import { h } from '../../shared/dom';
import { axisBottom, axisLeft } from '../../shared/chart/axes';
import { mountChart } from '../../shared/chart/frame';
import { bandScale, barsLayout, formatNumber, linearScale } from '../../shared/chart/layout';
import { drawBars, drawRefLine } from '../../shared/chart/marks';
import { s } from '../../shared/chart/svg';
import type { Tip } from '../../shared/chart/tooltip';
import { pointsElsewhere } from './points-note';
import { paceInput, type PaceChart } from './types';

const DONE = 'var(--s-completed)';
const AVERAGE = 'var(--accent)';

function note(host: HTMLElement, text: string): { destroy(): void } {
  const p = h('p', { class: 'sprint-muted pace-note' }, text);
  host.append(p);
  return { destroy: () => p.remove() };
}

export const velocity: PaceChart = {
  id: 'velocity',
  title: 'Velocity',
  points: true,
  render(host, ctx) {
    if (!ctx.usePoints) return note(host, 'Velocity needs story points; this profile has no points field.');
    const off = pointsElsewhere(host, ctx);
    if (off) return off;
    const { entries: data, average: avg } = velocityData(paceInput(ctx));
    const finished = data.filter((d) => !d.running);
    if (data.length === 0) return note(host, 'No finished sprints yet.');
    const fmt = formatNumber;
    const average = avg?.value ?? null;
    const averageLabel = avg ? `avg of last ${avg.n}: ${fmt(avg.value)} pts` : '';
    const tip = (d: Entry): Tip => ({
      title: d.running ? `${d.name} (running)` : d.name,
      rows: [{ label: d.running ? 'Done so far' : 'Done', value: `${fmt(d.value)} pts`, color: DONE }],
    });
    const select = (d: Entry): void => ctx.selectSprint(d.index);

    const chart = mountChart(host, {
      width: ctx.headless?.width,
      summary:
        `Story points done in each of the last ${finished.length} finished sprints` +
        (avg ? `, ${averageLabel}` : '') +
        (data.some((d) => d.running) ? ', and in the running sprint so far' : '') +
        '. Select a bar to open that sprint.',
      height: 230,
      legend: [
        { label: 'Done in a finished sprint', color: DONE },
        ...(data.some((d) => d.running)
          ? [{ label: 'Running sprint, so far', color: DONE, kind: 'outline' as const }]
          : []),
        ...(average === null ? [] : [{ label: averageLabel, color: AVERAGE, kind: 'dashed' as const }]),
      ],
      table: {
        caption: 'Story points done per sprint',
        columns: ['Sprint', 'Points done', 'Status'],
        rows: data.map((d) => [d.name, fmt(d.value), d.running ? 'running' : 'finished']),
      },
      draw({ g, width, height, tooltip }) {
        const x = bandScale(
          data.map((d) => d.name),
          width,
          0.35,
        );
        const y = linearScale(Math.max(1, average ?? 0, ...data.map((d) => d.value)), height);
        axisLeft(g, y, width, { unit: 'pts' });
        axisBottom(g, x, height);
        const keys = data.map((d) => d.name);
        const bars = barsLayout(
          data.map((d) => ({ values: [d.value] })),
          keys,
          x,
          y,
          'grouped',
        );
        const rects = drawBars(g, bars, () => DONE);
        const labels = s('g', { class: 'chart-values' });
        rects.forEach((r, i) => {
          const d = data[i];
          const b = bars[i];
          if (!d || !b) return;
          if (d.running) r.classList.add('chart-bar-running');
          if (d.index === ctx.sprint) r.classList.add('chart-bar-selected');
          tooltip.bind(r, tip(d), {
            onActivate: () => select(d),
            label: `${d.name}${d.running ? ', running' : ''}: ${fmt(d.value)} points done. Open this sprint.`,
          });
          labels.append(
            s(
              'text',
              { class: 'chart-value', x: b.x + b.width / 2, y: b.y - 5, 'text-anchor': 'middle' },
              fmt(d.value),
            ),
          );
        });
        if (average !== null) {
          drawRefLine(g, { y: y(average), width, color: AVERAGE });
        }
        // Value labels above the average line, so it never strikes through them.
        g.append(labels);
      },
    });
    return chart;
  },
};
