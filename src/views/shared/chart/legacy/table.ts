import { h } from '../../dom';

export interface TableData {
  /** Names the table for screen readers (also shown above it). */
  caption: string;
  columns: readonly string[];
  /** Cells as text; the first cell of a row is its header. */
  rows: readonly (readonly string[])[];
}

/** The table fallback: the numbers a chart draws, as a plain table. */
export function dataTable(data: TableData): HTMLElement {
  const head = h('tr', {}, ...data.columns.map((c) => h('th', { scope: 'col' }, c)));
  const body = data.rows.map((row) =>
    h('tr', {}, ...row.map((cell, i) => (i === 0 ? h('th', { scope: 'row' }, cell) : h('td', {}, cell)))),
  );
  return h(
    'table',
    { class: 'chart-table' },
    h('caption', {}, data.caption),
    h('thead', {}, head),
    h('tbody', {}, ...body),
  );
}
