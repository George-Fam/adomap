import {
  CYCLE_PERCENT as PERCENT,
  CYCLE_WINDOW as WINDOW,
  cycleData,
  cycleUnit,
  missingFields,
  type FinishedItem as Finished,
} from '../../../domain/pace/cycleTime';
import { plural } from '../../../domain/pace/stats';
import { localDate } from '../../../domain/sprints';
import { axisBottom, axisLeft } from '../../shared/chart/axes';
import { mountChart } from '../../shared/chart/frame';
import { formatNumber, linearScale, timeScale } from '../../shared/chart/layout';
import { drawDots, drawRefLine } from '../../shared/chart/marks';
import type { Tip } from '../../shared/chart/tooltip';
import { h } from '../../shared/dom';
import { paceInput, type PaceChart } from './types';

const DAY = 86_400_000;

const DONE = 'var(--s-completed)';
const LINE = 'var(--fg)';

function note(host: HTMLElement, text: string): { destroy(): void } {
  const p = h('p', { class: 'sprint-muted pace-note' }, text);
  host.append(p);
  return { destroy: () => p.remove() };
}

function missingNote(host: HTMLElement, what: string, missing: string[]): { destroy(): void } {
  const them = missing.length > 1 ? 'them' : 'it';
  return note(
    host,
    `${what} needs ${missing.join(' and ')}; this profile has none. Set ${them} in Profile, under Fields.`,
  );
}

/** " 2 finished items without usable dates left out.", or '' for none. `what` is singular. */
function skipped(n: number, what: string, after = ''): string {
  return n === 0 ? '' : ` ${plural(n, what)}${after} without usable dates left out.`;
}

function day(iso: string | null): string {
  const d = localDate(iso);
  return d ? `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}` : '';
}

function days(n: number, unit: string): string {
  return `${formatNumber(n)} ${unit}${n === 1 ? '' : 's'}`;
}

const ref = (p: number, unit: string): string => `${PERCENT}th percentile: ${days(p, unit)}`;

export const cycleTime: PaceChart = {
  id: 'cycle-time',
  title: 'Cycle time',
  wide: true,
  render(host, ctx) {
    const missing = missingFields(ctx.view.profile, true);
    if (missing.length > 0) return missingNote(host, 'Cycle time', missing);
    const data = cycleData(paceInput(ctx));
    const { finished, p } = data;
    const unit = cycleUnit(ctx.view.calendar);
    if (finished.length === 0) {
      return note(
        host,
        `No finished items with an activated and a closed date in the last ${WINDOW} sprints.` +
          skipped(data.skippedFinished, 'finished item'),
      );
    }
    const tip = (d: Finished): Tip => ({
      title: `#${d.item.id} ${d.item.title}`,
      rows: [
        { label: 'Closed', value: day(d.item.closed), color: DONE },
        { label: 'Cycle time', value: days(d.days, unit) },
        { label: 'Type', value: d.item.item_type },
      ],
    });
    const rows = [...finished].sort((a, b) => a.closed - b.closed);
    const left = skipped(data.skippedFinished, 'finished item');
    return mountChart(host, {
      width: ctx.headless?.width,
      summary:
        `Cycle time of ${finished.length} finished items from ${data.from} to ${data.to}: ${unit}s from activated to closed, by closing date` +
        (p === null ? '' : `, ${ref(p, unit)}`) +
        '. Select a point to open the item.' +
        left,
      height: 260,
      legend: [
        { label: `Finished item (${finished.length})`, color: DONE },
        ...(p === null ? [] : [{ label: ref(p, unit), color: LINE, kind: 'dashed' as const }]),
        ...(left ? [{ label: left.trim(), color: 'var(--muted)', kind: 'outline' as const }] : []),
      ],
      table: {
        caption: `Finished items: cycle time in ${unit}s`,
        columns: ['Item', 'Title', 'Closed', `Cycle time (${unit}s)`],
        rows: rows.map((d) => [`#${d.item.id}`, d.item.title, day(d.item.closed), formatNumber(d.days)]),
      },
      draw({ g, width, height, tooltip }) {
        const first = Math.min(...finished.map((f) => f.closed));
        const last = Math.max(...finished.map((f) => f.closed));
        const pad = Math.max(DAY, (last - first) * 0.03);
        const x = timeScale(new Date(first - pad), new Date(Math.max(last, first + DAY) + pad), width);
        const y = linearScale(Math.max(4, p ?? 0, ...finished.map((f) => f.days)), height);
        axisLeft(g, y, width, { unit: `${unit}s` });
        axisBottom(g, x, height, { ticks: Math.max(2, Math.floor(width / 90)) });
        if (p !== null) drawRefLine(g, { y: y(p), width, color: LINE });
        const dots = drawDots(
          g,
          finished.map((f) => ({ x: x(new Date(f.closed)), y: y(f.days) })),
          DONE,
          5,
        );
        dots.forEach((c, i) => {
          const d = finished[i];
          if (!d) return;
          c.setAttribute('fill-opacity', '0.8');
          tooltip.bind(c, tip(d), {
            onActivate: () => ctx.actions.openItem(d.item.id),
            label: `#${d.item.id} ${d.item.title}, closed ${day(d.item.closed)}, cycle time ${days(d.days, unit)}. Open this item.`,
          });
        });
      },
    });
  },
};
