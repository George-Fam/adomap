import { currentIndex } from '../../../domain/sprints';
import { h } from '../../shared/dom';
import { axisBottom, axisLeft } from '../../shared/chart/axes';
import { mountChart } from '../../shared/chart/frame';
import { bandScale, barsLayout, formatNumber, linearScale } from '../../shared/chart/layout';
import { drawBars, drawRefLine } from '../../shared/chart/marks';
import { s } from '../../shared/chart/svg';
import type { Tip } from '../../shared/chart/tooltip';
import { recentAverage, sprintIndices, summarize, velocities, type Summary } from '../model';
import type { PaceChart, PaceContext } from './types';

/** How many finished sprints the chart shows at most. */
const LAST = 8;

const DONE = 'var(--s-completed)';
const AVERAGE = 'var(--accent)';

interface Entry {
  index: number;
  name: string;
  value: number;
  running: boolean;
}

interface Data {
  entries: Entry[];
  /** Mean of the last 3 sprints finished before the selected one, as the Sprint view's plan line computes it. */
  average: { value: number; n: number } | null;
}

/** The finished sprints (last `LAST`) and the running one, in column order, from the Sprint view's own model. */
function entries(ctx: PaceContext): Data {
  const { model, profile, asOf } = ctx.view;
  const perSprint = new Map<number, Summary>();
  for (const i of sprintIndices(model.columns)) {
    const items = model.groups.flatMap((g) => g.cells[i] ?? []).filter((it) => ctx.visible(it.id));
    perSprint.set(i, summarize(items, model.columns[i]?.finish ?? null, profile));
  }
  const all = velocities(model.columns, perSprint, asOf, ctx.sprint, ctx.usePoints);
  const before = all.filter((v) => v.index < ctx.sprint).map((v) => v.value);
  const value = recentAverage(before);
  const average = value === null ? null : { value, n: Math.min(3, before.length) };
  const done = all.slice(-LAST).map((v): Entry => ({ ...v, running: false }));
  const now = currentIndex(model.columns, asOf);
  const col = model.columns[now];
  if (col?.path != null && !done.some((d) => d.index === now)) {
    const d = perSprint.get(now)?.done;
    done.push({ index: now, name: col.name, value: d ? (ctx.usePoints ? d.points : d.count) : 0, running: true });
  }
  return { entries: done, average };
}

function note(host: HTMLElement, text: string): { destroy(): void } {
  const p = h('p', { class: 'sprint-muted pace-note' }, text);
  host.append(p);
  return { destroy: () => p.remove() };
}

export const velocity: PaceChart = {
  id: 'velocity',
  title: 'Velocity',
  render(host, ctx) {
    if (!ctx.usePoints) return note(host, 'Velocity needs story points; this profile has no points field.');
    const { entries: data, average: avg } = entries(ctx);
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
