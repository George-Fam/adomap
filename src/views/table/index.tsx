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
import {
  memo,
  type FocusEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from 'react';
import '../../styles/table.css';
import { isDone } from '../../domain/workspace';
import type { ContentViewProps, ViewActions, ViewContext } from '../contract';
import { nextSort, sortRows, type ColumnKey, type SortState, type TableRow } from './rows';
import { cellText, tableColumns, tableRows, type TableColumn } from '../../domain/tableModel';
import { tableToCsvTable } from '../../domain/export/csv';
import { exportFileName } from '../../domain/export/files';
import { plural } from '../shared/format';
import { ExportButtons, NoCards, NoMatch, StateBadge } from '../shared/ui';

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

interface ScrollList {
  scrollTo(offset: number): void;
  scrollToItem(index: number, align: 'smart'): void;
}

interface ListOuterProps {
  children?: ReactNode;
  onScroll: (e: { currentTarget: EventTarget & HTMLElement }) => void;
  ref?: Ref<HTMLElement | null>;
}

// react-window normally scrolls its own outer div; here .tbl-scroll scrolls instead, and the ref
// and scroll events react-window gets come from it. closest() finds .tbl-scroll because an ancestor
// ref is not set yet on mount. The sticky header stays in the flow, so scrollTop N matches row offset N.
function ListOuter({ children, onScroll, ref }: ListOuterProps) {
  const rows = useRef<HTMLDivElement>(null);
  const box = () => rows.current?.closest<HTMLElement>('.tbl-scroll') ?? null;
  useImperativeHandle<HTMLElement | null, HTMLElement | null>(ref, box, []);
  useLayoutEffect(() => {
    const el = box();
    if (!el) return;
    const report = () => onScroll({ currentTarget: el });
    el.addEventListener('scroll', report, { passive: true });
    return () => el.removeEventListener('scroll', report);
  }, [onScroll]);
  return (
    <div className="tbl-rows" ref={rows}>
      {children}
    </div>
  );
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
  const [bodyHeight, setBodyHeight] = useState(0);
  const [scrollbarWidth, setScrollbarWidth] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  const list = useRef<ScrollList>(null);
  // Stable: the list draws each row with this function as its component; a new one would mount every row again.
  const renderRow = useCallback<RowRenderer<TableRow>>(
    ({ item }, style) => <Row key={item.item.id} r={item} style={style} />,
    [],
  );
  // Stable: the list (a `PureComponent`) draws its rows again on new props.
  const listProps = useMemo(
    () =>
      ({
        ref: list,
        itemKey: (index: number, data: { rowId: TableRowId }[]) => String(data[index]?.rowId ?? index),
        outerElementType: ListOuter,
        overscanCount: 6,
      }) as object,
    [],
  );
  const sorted = useMemo(() => sortRows(rows, sort, profile), [rows, sort, profile]);
  const shownRows = useMemo(() => sorted.filter((r) => visible(r.item.id)), [sorted, visible]);
  const columns = useMemo(() => columnsOf(allColumns, ctx, actions), [allColumns, ctx, actions]);
  const sizing = useMemo(() => sizesFor(allColumns, rows), [allColumns, rows]);
  const selectedItems = useMemo(() => new Set<TableRowId>(selected.id === null ? [] : [selected.id]), [selected]);
  // Used as an effect dependency so ResizeObserver attaches once the grid renders.
  const empty = rows.length === 0;

  useLayoutEffect(() => {
    const box = scroller.current;
    if (!box) return;
    const ro = new ResizeObserver(([entry]) => {
      if (!entry) return;
      setScrollbarWidth(box.getBoundingClientRect().width - entry.contentRect.width);
      const head = box.querySelector<HTMLElement>('.tbl-head')?.offsetHeight ?? 0;
      setBodyHeight(Math.max(ROW_PX, box.clientHeight - head));
      // Firefox resets a hidden box's scroll position without a scroll event; resync so the list does not draw the wrong rows.
      if (box.clientHeight > 0) list.current?.scrollTo(box.scrollTop);
    });
    ro.observe(box);
    return () => ro.disconnect();
  }, [empty]);

  // The grid counts the body rows only; the header row counts too (`aria-rowindex` starts at 2).
  useLayoutEffect(() => {
    scroller.current?.querySelector('[role="grid"]')?.setAttribute('aria-rowcount', String(shownRows.length + 1));
  }, [empty, shownRows.length]);

  // Scroll virtualized rows into view before focusing; otherwise moving past rendered rows drops the focused element.
  const onGridKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const target = e.target as HTMLElement;
    const row = target.closest<HTMLElement>('.tbl-row[aria-rowindex]');
    if (!row) return;
    const cell = target === row ? null : target.closest<HTMLElement>('[role="gridcell"]');
    const col = cell ? [...row.querySelectorAll('[role="gridcell"]')].indexOf(cell) : -1;
    const at = Number(row.getAttribute('aria-rowindex')) - 2;
    const page = Math.max(1, Math.floor(bodyHeight / ROW_PX) - 1);
    const last = shownRows.length - 1;
    const edge = !cell || e.ctrlKey;
    const to =
      e.key === 'ArrowDown'
        ? at + 1
        : e.key === 'ArrowUp'
          ? at - 1
          : e.key === 'Home' && edge
            ? 0
            : e.key === 'End' && edge
              ? last
              : e.key === 'PageDown'
                ? at + page
                : e.key === 'PageUp'
                  ? at - page
                  : null;
    if (to === null || Number.isNaN(at)) return;
    e.preventDefault();
    const index = Math.min(last, Math.max(0, to));
    list.current?.scrollToItem(index, 'smart');
    requestAnimationFrame(() => {
      const next = scroller.current?.querySelector<HTMLElement>(`.tbl-row[aria-rowindex="${index + 2}"]`);
      const into = col >= 0 ? next?.querySelectorAll<HTMLElement>('[role="gridcell"]')[col] : null;
      (into ?? next)?.focus();
    });
  };

  // The browser counts a row under the sticky header as visible, so keyboard focus can land on a
  // covered row. scroll-padding-top is not used because Chromium then centres the focused row and
  // Page Down moves half a page. :active leaves mouse presses alone, so the row does not move under the pointer.
  const onGridFocus = (e: FocusEvent<HTMLDivElement>): void => {
    const box = scroller.current;
    const head = box?.querySelector('.tbl-head');
    const row = e.target.closest('.tbl-row');
    if (!box || !head || !row || row.matches(':active')) return;
    const covered = head.getBoundingClientRect().bottom - row.getBoundingClientRect().top;
    if (covered > 0) box.scrollTop -= covered;
  };

  // Ref avoids scrolling to the selection when only the filter changes.
  const shownNow = useRef(shownRows);
  useLayoutEffect(() => {
    shownNow.current = shownRows;
  });
  // On `selected`, not its id: selecting the same item again scrolls to it again.
  useEffect(() => {
    if (selected.id === null) return;
    const at = shownNow.current.findIndex((r) => r.item.id === selected.id);
    if (at >= 0) list.current?.scrollToItem(at, 'smart');
  }, [selected]);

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
      <div className="tbl-scroll" ref={scroller} hidden={shownRows.length === 0}>
        <DataGrid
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
          containerWidthOffset={-scrollbarWidth}
          columnSizingOptions={sizing}
          aria-label="Cards"
          onKeyDown={onGridKeyDown}
          onFocus={onGridFocus}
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
          <DataGridBody<TableRow> itemSize={ROW_PX} height={bodyHeight} listProps={listProps}>
            {renderRow}
          </DataGridBody>
        </DataGrid>
      </div>
    </div>
  );
}
