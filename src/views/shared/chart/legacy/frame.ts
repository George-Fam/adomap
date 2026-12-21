import '../../../../styles/chart.css';
import { h, uid } from '../../dom';
import { legend, type LegendItem } from './legend';
import { exportFileName } from '../../../../domain/export/files';
import { exportActions } from '../../exportActions';
import { s } from '../svg';
import { dataTable, type TableData } from './table';
import { createTooltip, type Tooltip } from './tooltip';

export interface Margin {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** What `draw` gets: the plot group (origin at the plot's top-left) and its size in px. */
export interface Plot {
  g: SVGGElement;
  width: number;
  height: number;
  tooltip: Tooltip;
}

export interface ChartOptions {
  /** A one-sentence summary of what the chart shows, for screen readers. */
  summary: string;
  /** Outer height in px. Default 240. */
  height?: number;
  margin?: Partial<Margin>;
  legend?: readonly LegendItem[];
  /** The same numbers as a table; adds the "Show table" toggle. */
  table?: TableData;
  /** More controls or notes for the header, before the "Show table" toggle (a view switch, say). */
  controls?: readonly HTMLElement[];
  /**
   * A fixed outer width in px, for drawing without a page layout (the MCP server's images): no
   * ResizeObserver then. Absent: the width of the container, followed as it changes.
   */
  width?: number;
  /** The project's name for the "Export CSV" file name; the export comes with the table (not when `width` is set). */
  exportProject?: string;
  /** Draws the marks into `plot.g`. Runs again, on an emptied group, whenever the width changes. */
  draw(plot: Plot): void;
}

export interface ChartHandle {
  /** Draw again, for example after the data changed. */
  redraw(): void;
  destroy(): void;
}

const MARGIN: Margin = { top: 22, right: 12, bottom: 30, left: 36 };

/**
 * Mounts a chart in `host`: legend, "Show table" toggle, an SVG that follows the width of its
 * container (ResizeObserver; or has `opts.width`) and the table fallback. The SVG is a labelled group whose marks are
 * focusable; colours come from CSS variables, so a theme change needs no redraw.
 */
export function mountChart(host: HTMLElement, opts: ChartOptions): ChartHandle {
  const margin = { ...MARGIN, ...opts.margin };
  const height = opts.height ?? 240;
  const svg = s('svg', {
    class: 'chart-svg',
    role: 'group',
    'aria-roledescription': 'chart',
    'aria-label': opts.summary,
  });
  const stage = h('div', { class: 'chart-stage' }, svg);
  const tooltip = createTooltip(stage);
  const bar = h('div', { class: 'chart-bar-top' });
  const key = opts.legend && opts.legend.length > 0 ? legend(opts.legend) : null;
  if (key) bar.append(key);
  const root = h('div', { class: 'chart' }, bar, stage);
  // Kept together at the end of the header.
  const actions = h('div', { class: 'chart-actions' }, ...(opts.controls ?? []));

  let toggle: HTMLButtonElement | null = null;
  if (opts.table) {
    const table = dataTable(opts.table);
    const wrap = h('div', { class: 'chart-table-wrap', id: uid('chart-table'), hidden: true });
    if (opts.width === undefined) {
      const data = opts.table;
      wrap.append(
        h(
          'div',
          { class: 'chart-export' },
          exportActions({
            table: () => ({ columns: data.columns, rows: data.rows }),
            fileName: () => exportFileName(opts.exportProject, data.caption, new Date()),
          }),
        ),
      );
    }
    wrap.append(table);
    toggle = h(
      'button',
      { type: 'button', class: 'chart-toggle', 'aria-pressed': 'false', 'aria-controls': wrap.id },
      'Show table',
    );
    toggle.addEventListener('click', () => {
      const on = wrap.hidden;
      wrap.hidden = !on;
      stage.hidden = on;
      if (key) key.hidden = on; // The legend only describes the chart.
      toggle?.setAttribute('aria-pressed', String(on));
      if (toggle) toggle.textContent = on ? 'Show chart' : 'Show table';
      if (!on) paint();
    });
    actions.append(toggle);
    root.append(wrap);
  }
  if (actions.childElementCount > 0) bar.append(actions);
  host.append(root);

  let width = 0;
  function paint(): void {
    const w = opts.width ?? stage.clientWidth;
    if (w <= 0) return;
    width = w;
    tooltip.hide();
    svg.replaceChildren();
    svg.setAttribute('viewBox', `0 0 ${w} ${height}`);
    svg.setAttribute('width', String(w));
    svg.setAttribute('height', String(height));
    const g = s('g', { transform: `translate(${margin.left},${margin.top})` });
    svg.append(g);
    opts.draw({
      g,
      width: Math.max(10, w - margin.left - margin.right),
      height: Math.max(10, height - margin.top - margin.bottom),
      tooltip,
    });
  }

  let observer: ResizeObserver | null = null;
  if (opts.width === undefined) {
    observer = new ResizeObserver(() => {
      if (stage.clientWidth !== width) paint();
    });
    observer.observe(stage);
  }
  paint();

  return {
    redraw: paint,
    destroy() {
      observer?.disconnect();
      root.remove();
    },
  };
}
