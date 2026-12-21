import '../../../styles/chart.css';
import { render, type ComponentChildren, type VNode } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { exportFileName } from '../../../domain/export/files';
import { uid } from '../dom';
import { Adopted } from '../preact';
import { exportActions } from '../exportActions';
import { Legend, type LegendItem } from './legend';
import { DataTable, type TableData } from './table';
import { useTooltip, type TipApi } from './tooltip';

export interface Margin {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** What the plot's children get: its size in px (origin at the plot's top-left). */
export interface Plot {
  width: number;
  height: number;
  /** The tooltip of the marks (`tipProps`). */
  tip: TipApi;
}

export interface ChartProps {
  /** A one-sentence summary of what the chart shows, for screen readers. */
  summary: string;
  /** Outer height in px. Default 240. */
  height?: number;
  margin?: Partial<Margin>;
  legend?: readonly LegendItem[];
  /** The same numbers as a table; adds the "Show table" toggle. */
  table?: TableData;
  /** More controls or notes for the header, before the "Show table" toggle. */
  controls?: ComponentChildren;
  /** A fixed outer width in px (an image, a widget): no ResizeObserver then. */
  width?: number;
  /** The project's name for the "Export CSV" file name (not when `width` is set). */
  exportProject?: string;
  /** The marks, for the plot's size; called again when the width changes. */
  children: (plot: Plot) => ComponentChildren;
}

const MARGIN: Margin = { top: 22, right: 12, bottom: 30, left: 36 };

/**
 * A chart: legend, "Show table" toggle, an SVG that follows the width of its container
 * (ResizeObserver; or has `width`) and the table fallback. The marks come from `children` and
 * diff in place when the data or the width change; colours come from CSS variables.
 */
export function Chart(props: ChartProps) {
  const margin = { ...MARGIN, ...props.margin };
  const height = props.height ?? 240;
  const stage = useRef<HTMLDivElement>(null);
  const [measured, setMeasured] = useState(0);
  const [table, setTable] = useState(false);
  // Unique in the page: each chart is its own Preact root, where `useId` starts again.
  const [tableId] = useState(() => uid('chart-table'));
  const { api, box } = useTooltip(stage);
  // The export reads the table drawn last.
  const latest = useRef(props);
  latest.current = props;

  useLayoutEffect(() => {
    const el = stage.current;
    if (props.width !== undefined || !el) return;
    // A hidden stage (the table shown) measures 0: keep the last width.
    const measure = (): void => {
      if (el.clientWidth > 0) setMeasured(el.clientWidth);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, [props.width]);
  const w = props.width ?? measured;
  useEffect(() => api.hide(), [w]);

  const legend = props.legend && props.legend.length > 0 ? props.legend : null;
  const data = props.table;
  const hasActions = data !== undefined || (props.controls !== undefined && props.controls !== null);
  return (
    <div class="chart">
      <div class="chart-bar-top">
        {legend && <Legend items={legend} hidden={table} />}
        {hasActions && (
          <div class="chart-actions">
            {props.controls}
            {data && (
              <button
                type="button"
                class="chart-toggle"
                aria-pressed={table}
                aria-controls={tableId}
                onClick={() => setTable(!table)}
              >
                {table ? 'Show chart' : 'Show table'}
              </button>
            )}
          </div>
        )}
      </div>
      <div class="chart-stage" ref={stage} hidden={table}>
        <svg
          class="chart-svg"
          role="group"
          aria-roledescription="chart"
          aria-label={props.summary}
          {...(w > 0 ? { viewBox: `0 0 ${w} ${height}`, width: w, height } : {})}
        >
          {w > 0 && (
            <g transform={`translate(${margin.left},${margin.top})`}>
              {props.children({
                width: Math.max(10, w - margin.left - margin.right),
                height: Math.max(10, height - margin.top - margin.bottom),
                tip: api,
              })}
            </g>
          )}
        </svg>
        {box}
      </div>
      {data && (
        <div class="chart-table-wrap" id={tableId} hidden={!table}>
          {props.width === undefined && (
            <div class="chart-export">
              <Adopted
                cls="export-actions"
                make={() =>
                  exportActions({
                    table: () => ({
                      columns: latest.current.table?.columns ?? [],
                      rows: latest.current.table?.rows ?? [],
                    }),
                    fileName: () =>
                      exportFileName(latest.current.exportProject, latest.current.table?.caption ?? '', new Date()),
                  })
                }
              />
            </div>
          )}
          <DataTable data={data} />
        </div>
      )}
    </div>
  );
}

/** Renders `vnode` into `host` (a pace chart's container); `destroy` unmounts it. */
export function mountView(host: HTMLElement, vnode: VNode): { destroy(): void } {
  render(vnode, host);
  return { destroy: () => render(null, host) };
}
