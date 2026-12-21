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
import { Body1Strong } from '@fluentui/react-components';
import type { ReactNode } from 'react';

/**
 * A titled, labelled region for one chart: a `section` named by its heading, around the chart
 * (`children`, in a host with class `hostClass`). `id` must be unique in the page.
 */
export function ChartRegion(props: {
  id: string;
  title: string;
  className?: string;
  hostClass?: string;
  children: ReactNode;
}) {
  const titleId = `${props.id}-title`;
  return (
    <section
      className={props.className ? `chart-region ${props.className}` : 'chart-region'}
      id={props.id}
      aria-labelledby={titleId}
    >
      <Body1Strong as="h4" className="chart-title" id={titleId}>
        {props.title}
      </Body1Strong>
      <div className={props.hostClass ? `chart-host ${props.hostClass}` : 'chart-host'}>{props.children}</div>
    </section>
  );
}
