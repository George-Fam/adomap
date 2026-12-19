import {
  agingLimit,
  CYCLE_PERCENT as PERCENT,
  CYCLE_WINDOW as WINDOW,
  cycleData,
  cycleUnit,
  missingFields,
  stateOrder,
  type AgingItem as Aging,
  type FinishedItem as Finished,
} from '../../../domain/pace/cycleTime';
import { percentile, plural } from '../../../domain/pace/stats';
import { localDate } from '../../../domain/sprints';
import { axisBottom, axisLeft } from '../../shared/chart/axes';
import { mountChart } from '../../shared/chart/frame';
import { bandScale, formatNumber, linearScale, timeScale } from '../../shared/chart/layout';
import { drawDots, drawRefLine } from '../../shared/chart/marks';
import { s } from '../../shared/chart/svg';
import type { Tip } from '../../shared/chart/tooltip';
import { h } from '../../shared/dom';
import { paceInput, type PaceChart } from './types';

const DAY = 86_400_000;

const DONE = 'var(--s-completed)';
const ACTIVE = 'var(--s-in_progress)';
const OVER = 'var(--warn)';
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

/**
 * The top of the aging chart's axis in days, before rounding to nice ticks. With a percentile of
 * finished items: three times it, so the line sits low and items far past it are drawn at the top
 * edge however many there are. Without one: the 90th percentile of the ages. At least 4.
 */
export function agingAxisTop(ages: readonly number[], limit: number | null): number {
  if (limit !== null) return Math.max(4, 3 * limit);
  return Math.max(4, percentile(ages, 90) ?? 0);
}

export const cycleTime: PaceChart = {
  id: 'cycle-time',
  title: 'Cycle time',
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

export const aging: PaceChart = {
  id: 'aging-wip',
  title: 'Aging work in progress',
  render(host, ctx) {
    const missing = missingFields(ctx.view.profile, false);
    if (missing.length > 0) return missingNote(host, 'Aging work in progress', missing);
    const data = cycleData(paceInput(ctx));
    const { aging: items } = data;
    const unit = cycleUnit(ctx.view.calendar);
    // The line is the percentile of finished items, so it needs the closed date field too.
    const limit = agingLimit(ctx.view.profile, data);
    if (items.length === 0) {
      return note(
        host,
        'No items in progress with an activated date.' + skipped(data.skippedAging, 'item', ' in progress'),
      );
    }
    const over = (a: Aging): boolean => limit !== null && a.days > limit;
    const states = stateOrder(ctx.view.profile, items);
    const sorted = [...items].sort((a, b) => b.days - a.days);
    const tip = (a: Aging): Tip => ({
      title: `#${a.item.id} ${a.item.title}`,
      rows: [
        { label: 'In progress', value: days(a.days, unit), color: over(a) ? OVER : ACTIVE },
        { label: 'State', value: a.item.state },
        ...(limit === null ? [] : [{ label: `${PERCENT}th percentile`, value: days(limit, unit) }]),
      ],
    });
    const nOver = items.filter(over).length;
    const scale = (height: number) =>
      linearScale(
        agingAxisTop(
          items.map((a) => a.days),
          limit,
        ),
        height,
      );
    const cap = scale(100).domain()[1] ?? 0;
    const beyond = items.filter((a) => a.days > cap);
    const nBeyond = beyond.length;
    const beyondText = nBeyond === 0 ? '' : `${nBeyond} beyond the axis, drawn at its top edge`;
    const left = skipped(data.skippedAging, 'item', ' in progress');
    return mountChart(host, {
      width: ctx.headless?.width,
      summary:
        `Age of ${items.length} items in progress, in ${unit}s since activated, by state` +
        (limit === null ? '' : `, against the ${ref(limit, unit)} of finished items; ${nOver} above it`) +
        (nBeyond === 0 ? '' : `; ${beyondText}, the oldest ${days(Math.max(...beyond.map((a) => a.days)), unit)}`) +
        '. Select a point to open the item.' +
        left,
      height: 260,
      legend: [
        { label: `In progress (${items.length - nOver})`, color: ACTIVE },
        ...(limit === null
          ? []
          : [
              { label: `Above the percentile (${nOver})`, color: OVER },
              { label: ref(limit, unit), color: LINE, kind: 'dashed' as const },
            ]),
        ...(nBeyond === 0 ? [] : [{ label: beyondText, color: ACTIVE, kind: 'outline' as const }]),
        ...(left ? [{ label: left.trim(), color: 'var(--muted)', kind: 'outline' as const }] : []),
      ],
      table: {
        caption: `Items in progress: ${unit}s since activated`,
        columns: ['Item', 'Title', 'State', `${unit[0]?.toUpperCase()}${unit.slice(1)}s since activated`],
        rows: sorted.map((a) => [`#${a.item.id}`, a.item.title, a.item.state, formatNumber(a.days)]),
      },
      draw({ g, width, height, tooltip }) {
        const x = bandScale(states, width, 0.2);
        const y = scale(height);
        axisLeft(g, y, width, { unit: `${unit}s` });
        axisBottom(g, x, height);
        if (limit !== null) drawRefLine(g, { y: y(limit), width, color: LINE });
        // Items of one state spread sideways in the band so that equal ages do not hide each other.
        const seen = new Map<string, number>();
        const slots = Math.max(1, Math.min(5, Math.floor(x.bandwidth() / 14)));
        const pts = sorted.map((a) => {
          const k = seen.get(a.item.state) ?? 0;
          seen.set(a.item.state, k + 1);
          const off = (k % slots) - (slots - 1) / 2;
          return { x: (x(a.item.state) ?? 0) + x.bandwidth() / 2 + off * 14, y: y(Math.min(a.days, cap)) };
        });
        // One age label per state for the items beyond the axis, beside the rightmost marker.
        const overAxis = new Map<string, { x: number; y: number; ages: number[] }>();
        drawDots(g, pts, ACTIVE, 5.5).forEach((dot, i) => {
          const a = sorted[i];
          const pt = pts[i];
          if (!a || !pt) return;
          let c: SVGElement = dot;
          if (a.days > cap) {
            // Beyond the axis: an upward triangle at the top edge, with the age beside it.
            const top = pt.y + 7;
            c = s('path', {
              class: 'chart-dot',
              d: `M${pt.x},${top - 7} L${pt.x - 6},${top + 4} L${pt.x + 6},${top + 4} Z`,
            });
            dot.replaceWith(c);
            const group = overAxis.get(a.item.state) ?? { x: pt.x, y: top, ages: [] };
            group.x = Math.max(group.x, pt.x);
            group.ages.push(a.days);
            overAxis.set(a.item.state, group);
          }
          c.setAttribute('fill', over(a) ? OVER : ACTIVE);
          c.setAttribute('fill-opacity', '0.85');
          tooltip.bind(c, tip(a), {
            onActivate: () => ctx.actions.openItem(a.item.id),
            label: `#${a.item.id} ${a.item.title}, ${a.item.state}, ${days(a.days, unit)} in progress${over(a) ? ', above the percentile' : ''}${a.days > cap ? ', beyond the axis' : ''}. Open this item.`,
          });
        });
        for (const { x: gx, y: gy, ages } of overAxis.values()) {
          const lo = Math.min(...ages);
          const hi = Math.max(...ages);
          const short = ctx.view.calendar ? 'wd' : 'd';
          const text = lo === hi ? `${formatNumber(hi)} ${short}` : `${formatNumber(lo)}–${formatNumber(hi)} ${short}`;
          g.append(s('text', { class: 'chart-value', x: gx + 9, y: gy, dy: '0.32em' }, text));
        }
      },
    });
  },
};
