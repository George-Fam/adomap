import type { TeamCalendar } from '../../../../api/generated/TeamCalendar';
import type { ScaleLinear } from 'd3-scale';
import type { BurndownPoint } from '../../../../domain/pace/burndown';
import { axisBottom } from '../../../shared/chart/legacy/axes';
import { s } from '../../../shared/chart/svg';
import { h } from '../../../shared/dom';
import { dayMonth } from '../../../shared/format';

/**
 * The time axis of the day-based charts (burndown, cumulative flow): marks on the day boundaries
 * (where the points are), each day's date in the middle of its column, as a point is the end of the
 * day to its left. Dates are thinned to fit `step` px per day. `full` is the axis' y in the plot.
 */
export function drawDayAxis(
  g: SVGGElement,
  x: ScaleLinear<number, number>,
  full: number,
  points: readonly Pick<BurndownPoint, 'x' | 'day'>[],
  step: number,
): void {
  const every = Math.max(1, Math.ceil(46 / Math.max(1, step)));
  axisBottom(g, x, full, { tickValues: points.map((p) => p.x), format: () => '' });
  for (const p of points) {
    if (!p.day || (p.x - 1) % every !== 0) continue;
    g.append(
      s('text', { class: 'chart-tick', x: x(p.x - 0.5), y: full + 18, 'text-anchor': 'middle' }, dayMonth(p.day)),
    );
  }
}

/**
 * The chart header's day controls: the switch when it changes something (some days are working days,
 * some are not), a note without a team calendar, nothing otherwise.
 */
export function daysControls(
  calendar: TeamCalendar | null,
  switchable: boolean,
  only: boolean,
  onToggle?: (source: Element) => void,
): HTMLElement[] {
  if (!calendar) {
    return [h('span', { class: 'sprint-muted burndown-calendar' }, 'No team working days: every day counts')];
  }
  if (!switchable) return [];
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
  if (onToggle) toggle.addEventListener('click', () => onToggle(toggle));
  return [toggle];
}
