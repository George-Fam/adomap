import '../../../styles/chart.css';
import { ToggleButton } from '@fluentui/react-components';
import { DataAreaRegular, TableRegular } from '@fluentui/react-icons';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { exportFileName } from '../../../domain/export/files';
import { ExportButtons } from '../ui';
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
  controls?: ReactNode;
  /** A fixed outer width in px (an image, a widget): no ResizeObserver then. */
  width?: number;
  /** The project's name for the "Export CSV" file name (not when `width` is set). */
  exportProject?: string;
  /** The marks, for the plot's size; called again when the width changes. */
  children: (plot: Plot) => ReactNode;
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
  const tableId = useId();
  const { api, box } = useTooltip(stage);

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
  useEffect(() => api.hide(), [api, w]);

  const plotWidth = Math.max(10, w - margin.left - margin.right);
  const plotHeight = Math.max(10, height - margin.top - margin.bottom);
  const draw = props.children;
  // Kept while only the table toggle changes.
  const marks = useMemo(
    () => (w > 0 ? draw({ width: plotWidth, height: plotHeight, tip: api }) : null),
    [draw, w, plotWidth, plotHeight, api],
  );

  const legend = props.legend && props.legend.length > 0 ? props.legend : null;
  const data = props.table;
  const hasActions = data !== undefined || (props.controls !== undefined && props.controls !== null);
  return (
    <div className="chart">
      <div className="chart-bar-top">
        {legend && <Legend items={legend} hidden={table} />}
        {hasActions && (
          <div className="chart-actions">
            {props.controls}
            {data && (
              <ToggleButton
                size="small"
                className="chart-table-toggle"
                icon={table ? <DataAreaRegular /> : <TableRegular />}
                checked={table}
                aria-controls={tableId}
                onClick={() => setTable(!table)}
              >
                {table ? 'Show chart' : 'Show table'}
              </ToggleButton>
            )}
          </div>
        )}
      </div>
      <div className="chart-stage" ref={stage} hidden={table}>
        <svg
          className="chart-svg"
          role="group"
          aria-roledescription="chart"
          aria-label={props.summary}
          {...(w > 0 ? { viewBox: `0 0 ${w} ${height}`, width: w, height } : {})}
        >
          {marks && <g transform={`translate(${margin.left},${margin.top})`}>{marks}</g>}
        </svg>
        {box}
      </div>
      {data && (
        <div className="chart-table-wrap" id={tableId} hidden={!table}>
          {props.width === undefined && (
            <div className="chart-export">
              <ExportButtons
                table={() => ({ columns: data.columns, rows: data.rows })}
                fileName={() => exportFileName(props.exportProject, data.caption, new Date())}
              />
            </div>
          )}
          <DataTable data={data} />
        </div>
      )}
    </div>
  );
}
