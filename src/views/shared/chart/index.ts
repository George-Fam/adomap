/**
 * Chart helpers for the pace charts (#96), shared by every chart of `views/sprint/pace/`.
 *
 * WORKER (chart helpers) fills this folder, built on `d3-scale`, `d3-shape` and `d3-time`
 * (scales, ticks, path strings only; we draw the SVG ourselves, no chart library):
 * - axes (linear, time, band), with ticks and grid lines;
 * - a time scale over days (day boundaries as in `domain/sprints.ts`, #91);
 * - line, area, stacked area and bars;
 * - a tooltip and a legend;
 * - a table fallback with the same numbers (screen readers, copy-paste, no-SVG reading).
 *
 * SVG themed with the app's CSS variables only (`styles/index.css`: `--fg`, `--muted`, `--line`,
 * `--s-*` state colours, `--crit`...), so light and dark themes follow; keyboard and screen-reader
 * accessible (focusable marks, `aria-label`s, the table fallback). Each chart file draws through
 * these helpers, never with its own scales or colours.
 */
import { h } from '../dom';

/**
 * A titled, labelled region for one chart: `region` (a `section` named by its heading) and
 * `host`, the empty element the chart draws into. `id` must be unique in the page.
 */
export function chartRegion(id: string, title: string): { region: HTMLElement; host: HTMLElement } {
  const heading = h('h4', { class: 'chart-title', id: `${id}-title` }, title);
  const host = h('div', { class: 'chart-host' });
  const region = h('section', { class: 'chart-region', id, 'aria-labelledby': heading.id }, heading, host);
  return { region, host };
}
