import {
  createTableColumn,
  DataGridCell,
  DataGridHeaderCell,
  Link,
  TableCellLayout,
  Tooltip,
  type DataGridProps,
  type TableColumnDefinition,
  type TableColumnId,
  type TableColumnSizingOptions,
  type TableRowId,
} from '@fluentui/react-components';
import {
  DataGrid,
  DataGridBody,
  DataGridHeader,
  DataGridRow,
  type RowRenderer,
} from '@fluentui-contrib/react-data-grid-react-window';
import { memo, useCallback, useMemo, useState, type CSSProperties } from 'react';
import '../../styles/table.css';
import { isDone } from '../../domain/workspace';
import type { ContentViewProps, ViewActions, ViewContext } from '../contract';
import { nextSort, sortRows, type ColumnKey, type SortState, type TableRow } from './rows';
import { cellText, tableColumns, tableRows, type TableColumn } from '../../domain/tableModel';
import { tableToCsvTable } from '../../domain/export/csv';
import { exportFileName } from '../../domain/export/files';
import { plural } from '../shared/format';
import { ExportButtons, NoCards, NoMatch, StateBadge } from '../shared/ui';
import { SCROLL_BOX, useShowSelected, useVirtualRows } from '../shared/virtualRows';

const SIZES: Record<ColumnKey, TableColumnSizingOptions[string]> = {
  id: { minWidth: 48, idealWidth: 64, defaultWidth: 64 },
  title: { minWidth: 160, idealWidth: 300, defaultWidth: 300 },
  type: { minWidth: 64, idealWidth: 110, defaultWidth: 110 },
  group: { minWidth: 80, idealWidth: 180, defaultWidth: 180 },
  state: { minWidth: 72, idealWidth: 130, defaultWidth: 130 },
  iteration: { minWidth: 64, idealWidth: 110, defaultWidth: 110 },
  assignee: { minWidth: 64, idealWidth: 150, defaultWidth: 150 },
  points: { minWidth: 48, idealWidth: 72, defaultWidth: 72 },
  priority: { minWidth: 48, idealWidth: 80, defaultWidth: 80 },
  wave: { minWidth: 56, idealWidth: 80, defaultWidth: 80 },
  waits: { minWidth: 56, idealWidth: 100, defaultWidth: 100 },
};
// Per-column min-width caps derived from the longest cell value; longer values truncate with a
// title tooltip, and the table scrolls horizontally if minimums exceed the viewport. Title is
// omitted so it absorbs narrow widths.
const CAPS: Partial<Record<ColumnKey, number>> = {
  type: 150,
  group: 200,
  state: 220,
  iteration: 180,
  assignee: 120,
  wave: 120,
  waits: 160,
};
// Rough average character width plus room for cell padding, the sort icon, and the State badge.
const CHAR_PX = 6.8;
const PAD_PX = 24;

function sizesFor(cols: TableColumn[], rows: TableRow[]): TableColumnSizingOptions {
  return Object.fromEntries(
    cols.map((c) => {
      const base = SIZES[c.key];
      const cap = CAPS[c.key];
      if (cap === undefined) return [c.key, base];
      let longest = c.label.length;
      for (const r of rows) longest = Math.max(longest, cellText(r, c.key).length);
      const minWidth = Math.max(base.minWidth ?? 0, Math.min(cap, Math.ceil(longest * CHAR_PX + PAD_PX)));
      return [
        c.key,
        {
          ...base,
          minWidth,
          idealWidth: Math.max(base.idealWidth ?? 0, minWidth),
          defaultWidth: Math.max(base.defaultWidth ?? 0, minWidth),
        },
      ];
    }),
  ) as TableColumnSizingOptions;
}

// Must match the rendered small-size row height plus its bottom border for react-window positioning.
const ROW_PX = 35;
const NUMERIC = new Set<ColumnKey>(['id', 'points', 'priority']);

// Rows are pre-sorted by sortRows; Fluent DataGrid requires a two-argument compare to enable sorting.
const keepOrder = (_a: TableRow, _b: TableRow): number => 0;

const cellClass = (key: TableColumnId): string =>
  NUMERIC.has(key as ColumnKey) ? `tbl-cell col-${String(key)} col-num` : `tbl-cell col-${String(key)}`;

const Row = memo(function Row({ r, style }: { r: TableRow; style: CSSProperties }) {
  return (
    <DataGridRow<TableRow>
      className={isDone(r.item) ? 'tbl-row done' : 'tbl-row'}
      data-id={r.item.id}
      style={style}
      selectionCell={null}
    >
      {({ renderCell, columnId }) => <DataGridCell className={cellClass(columnId)}>{renderCell(r)}</DataGridCell>}
    </DataGridRow>
  );
});

function columnsOf(cols: TableColumn[], ctx: ViewContext, actions: ViewActions): TableColumnDefinition<TableRow>[] {
  return cols.map((col) =>
    createTableColumn<TableRow>({
      columnId: col.key,
      compare: keepOrder,
      renderHeaderCell: () => col.label,
      renderCell: (r) =>
        col.key === 'id' ? (
          <Tooltip content="Open in browser" relationship="description">
            <Link
              as="button"
              onClick={(e) => {
                e.stopPropagation();
                actions.openItem(r.item.id);
              }}
            >
              {String(r.item.id)}
            </Link>
          </Tooltip>
        ) : col.key === 'state' ? (
          <StateBadge item={r.item} profile={ctx.profile} />
        ) : (
          <TableCellLayout className="tbl-layout" truncate title={cellText(r, col.key)}>
            {cellText(r, col.key)}
          </TableCellLayout>
        ),
    }),
  );
}

function countLine(shown: TableRow[], total: number): string {
  const removed = shown.filter((r) => r.item.state_category === 'removed').length;
  const done = shown.filter((r) => isDone(r.item)).length - removed;
  const cards = shown.length === total ? plural(total, 'card') : `${shown.length} of ${plural(total, 'card')}`;
  return `${cards}: ${shown.length - done - removed} left, ${done} done${removed > 0 ? `, ${removed} removed` : ''}`;
}

export function TableView({ ctx, actions, visible, selected }: ContentViewProps) {
  const { model, profile } = ctx;
  const rows = useMemo(() => tableRows(model), [model]);
  const allColumns = useMemo(() => tableColumns(model, profile), [model, profile]);
  const [sort, setSort] = useState<SortState>({ key: 'state', dir: 'asc' });
  // Stable: the list draws each row with this function as its component; a new one would mount every row again.
  const renderRow = useCallback<RowRenderer<TableRow>>(
    ({ item }, style) => <Row key={item.item.id} r={item} style={style} />,
    [],
  );
  const sorted = useMemo(() => sortRows(rows, sort, profile), [rows, sort, profile]);
  const shownRows = useMemo(() => sorted.filter((r) => visible(r.item.id)), [sorted, visible]);
  const columns = useMemo(() => columnsOf(allColumns, ctx, actions), [allColumns, ctx, actions]);
  const sizing = useMemo(() => sizesFor(allColumns, rows), [allColumns, rows]);
  const selectedItems = useMemo(() => new Set<TableRowId>(selected.id === null ? [] : [selected.id]), [selected]);
  const empty = rows.length === 0;
  const { grid, size, show, listProps, onKeyDownCapture, onFocus } = useVirtualRows(shownRows.length, ROW_PX);
  useShowSelected(selected, shownRows, { grid, show });

  const onSortChange: DataGridProps['onSortChange'] = (_, data) => {
    if (data.sortColumn !== undefined) setSort((s) => nextSort(s, data.sortColumn as ColumnKey));
  };
  // Fluent clears selectedItems when clicking the selected row; fall back to selected.id to re-select it.
  const onSelectionChange: DataGridProps['onSelectionChange'] = (_, data) => {
    const [id] = [...data.selectedItems];
    actions.select(typeof id === 'number' ? id : selected.id);
  };

  if (empty)
    return (
      <div className="tbl-root">
        <NoCards ctx={ctx} actions={actions} />
      </div>
    );
  return (
    <div className="tbl-root">
      <div className="tbl-count">
        <span role="status">{countLine(shownRows, rows.length)}</span>
        <ExportButtons
          table={() => tableToCsvTable(allColumns, shownRows)}
          fileName={() => exportFileName(ctx.projectName, 'table', new Date())}
        />
      </div>
      {shownRows.length === 0 && <NoMatch actions={actions} />}
      <div className="tbl-scroll" {...SCROLL_BOX} hidden={shownRows.length === 0}>
        <DataGrid
          ref={grid}
          className="tbl"
          size="small"
          items={shownRows}
          columns={columns}
          getRowId={(r: TableRow) => r.item.id}
          sortable
          sortState={{
            sortColumn: sort.key,
            sortDirection: sort.dir === 'desc' ? 'descending' : 'ascending',
          }}
          onSortChange={onSortChange}
          selectionMode="single"
          selectedItems={selectedItems}
          onSelectionChange={onSelectionChange}
          focusMode="composite"
          resizableColumns
          // The rows render no selection cell: no width is kept for one. Fluent measures the grid's
          // parent with its scrollbar included; subtracting it stops columns being one scrollbar too
          // wide. Fractional on purpose (page zoom); zero with overlay scrollbars or when rows do not overflow.
          containerWidthOffset={size.width - size.outer}
          columnSizingOptions={sizing}
          aria-label="Cards"
          onKeyDownCapture={onKeyDownCapture}
          onFocus={onFocus}
        >
          <DataGridHeader className="tbl-head">
            <DataGridRow selectionCell={null}>
              {({ renderHeaderCell, columnId }) => (
                <DataGridHeaderCell className={`tbl-hcell ${cellClass(columnId)}`} button={{ className: 'tbl-hbtn' }}>
                  {renderHeaderCell()}
                </DataGridHeaderCell>
              )}
            </DataGridRow>
          </DataGridHeader>
          <DataGridBody<TableRow> itemSize={ROW_PX} height={size.height} listProps={listProps}>
            {renderRow}
          </DataGridBody>
        </DataGrid>
      </div>
    </div>
  );
}
