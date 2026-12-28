import {
  Button,
  Caption1,
  createTableColumn,
  DataGridCell,
  DataGridHeaderCell,
  Link,
  type DataGridProps,
  type TableColumnDefinition,
  type TableRowId,
} from '@fluentui/react-components';
import {
  DataGrid,
  DataGridBody,
  DataGridHeader,
  DataGridRow,
  type RowRenderer,
} from '@fluentui-contrib/react-data-grid-react-window';
import { memo, useMemo, useRef, type CSSProperties, type ReactNode } from 'react';
import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { ContentViewProps, ViewActions } from '../contract';
import { StateBadge } from '../shared/ui';
import { useShowSelected, useVirtualRows } from '../shared/virtualRows';
import { none } from './cells';
import { PartsCell, TipCell, type Part } from './parts';
import { COLUMNS, SORT, UNASSIGNED } from './text';

export interface GridRow {
  item: WorkItem;
  waiting: number[];
}

export interface Column<R> {
  id: string;
  label: string;
  share: number;
  // Text is cut to one line; anything else must fit the fixed height of a row by itself.
  cell?: (row: R) => ReactNode;
  // Instead of `cell`: several texts on one line, the first one the most important.
  parts?: (row: R) => { list: Part[]; warn: boolean };
  // Makes the heading sort. Null goes last both ways.
  value?: (row: R) => string | number | null;
  // The first click puts the highest value on top.
  desc?: boolean;
  // Left out in a narrow window: the text then goes to the second line under the title.
  minor?: (row: R) => string | number | null;
  // The full text of a cell that shows it cut.
  tip?: (row: R) => string[];
}

export type ActionColumn = Omit<Column<GridRow>, 'share'>;

export interface Sort {
  id: string;
  label: string;
  desc: boolean;
}

const ROW_PX = 48;
const PAD_PX = 16;
const NARROW_PX = 900;
// Below this the table scrolls sideways.
const MIN_PX = 600;
const LINKS = 3;

// The caption above a table: the order it is in now, and the way back to the order it opened in.
export function OrderNote({ order, sort, onReset }: { order: string; sort: Sort | null; onReset: () => void }) {
  const note = useRef<HTMLSpanElement>(null);
  // The button goes away with the click, so the focus moves to the text that says the new order.
  const reset = (): void => {
    note.current?.focus();
    onReset();
  };
  return (
    <>
      <span ref={note} tabIndex={-1} className="att-sorted">
        <Caption1>{sort ? SORT.by(sort.label) : order}</Caption1>
      </span>
      {sort && (
        <Button size="small" onClick={reset}>
          {SORT.back}
        </Button>
      )}
    </>
  );
}

function Waiting({ ids, select }: { ids: number[]; select: ViewActions['select'] }) {
  if (ids.length === 0) return <span className="att-muted">0</span>;
  return (
    <span className="att-line">
      <b>{ids.length}</b>{' '}
      <span className="att-sub">
        {ids.slice(0, LINKS).map((id) => (
          <Link
            as="button"
            key={id}
            onClick={(e) => {
              e.stopPropagation();
              select(id);
            }}
          >
            {`#${id}`}
          </Link>
        ))}
        {ids.length > LINKS && ` +${ids.length - LINKS}`}
      </span>
    </span>
  );
}

type Sized = Column<GridRow> & { px?: number };

function firstColumns(
  profile: Profile,
  select: ViewActions['select'],
  dropped: ReadonlyArray<Column<GridRow>> | null,
): Sized[] {
  const narrow = dropped !== null;
  const more = (r: GridRow): string[] => {
    if (!dropped) return [r.item.item_type];
    const others = dropped.flatMap((c) => {
      const text = c.minor?.(r) ?? null;
      return text === null ? [] : [`${c.label}: ${text}`];
    });
    return [`#${r.item.id}`, r.item.assignee || UNASSIGNED, r.item.item_type, ...others];
  };
  const hover = (text: string): string | undefined => (narrow ? undefined : text);
  const all: Sized[] = [
    {
      id: 'id',
      label: '#',
      share: 0,
      px: 72,
      value: (r) => r.item.id,
      cell: (r) => <span className="att-muted">{`#${r.item.id}`}</span>,
    },
    {
      id: 'item',
      label: COLUMNS.item,
      share: narrow ? 7 : 5,
      value: (r) => r.item.title,
      ...(narrow ? { tip: (r: GridRow) => [r.item.title, ...more(r)] } : {}),
      cell: (r) => (
        <span className="att-two">
          <span className="att-line" title={hover(r.item.title)}>
            {r.item.title}
          </span>
          <span className="att-line att-type" title={hover(r.item.item_type)}>
            {more(r).join(' · ')}
          </span>
        </span>
      ),
    },
    {
      id: 'assignee',
      label: COLUMNS.assignee,
      share: 0,
      px: 160,
      value: (r) => r.item.assignee || null,
      cell: (r) => r.item.assignee || none(UNASSIGNED),
    },
    {
      id: 'state',
      label: COLUMNS.state,
      share: 0,
      px: narrow ? 128 : 140,
      value: (r) => r.item.state,
      cell: (r) => <StateBadge item={r.item} profile={profile} />,
    },
    {
      id: 'waiting',
      label: COLUMNS.waiting,
      share: 0,
      px: narrow ? 92 : 128,
      value: (r) => r.waiting.length,
      desc: true,
      cell: (r) => <Waiting ids={r.waiting} select={select} />,
    },
  ];
  return narrow ? all.filter((c) => c.id !== 'id' && c.id !== 'assignee') : all;
}

const OWN_SHARE = 9;

// The own columns share the same width in every filter, so the first columns keep their place.
function columnsFor(
  first: Sized[],
  own: ReadonlyArray<Column<GridRow>>,
  action: ActionColumn | undefined,
  width: number,
) {
  const narrow = width < NARROW_PX;
  const kept = narrow ? own.filter((c) => !c.minor) : own;
  const shares = kept.reduce((n, c) => n + c.share, 0);
  const actionPx = narrow ? 40 : 48;
  const all: Sized[] = [
    ...first,
    ...kept.map((c) => ({ ...c, share: (c.share * OWN_SHARE) / shares })),
    ...(action ? [{ ...action, share: 0, px: actionPx }] : []),
  ];
  // Without an action its width stays free, so the other columns do not move between filters.
  const fixed = all.reduce((n, c) => n + (c.px ?? 0), action ? 0 : actionPx);
  const one = (width - fixed) / all.reduce((n, c) => n + c.share, 0);
  return all.map((c) => ({ ...c, px: c.px ?? Math.floor(c.share * one) }));
}

function Cell({ row, column }: { row: GridRow; column: Column<GridRow> & { px: number } }) {
  if (column.parts) return <PartsCell {...column.parts(row)} px={column.px - PAD_PX} />;
  const content = column.cell?.(row);
  if (column.tip) return <TipCell tip={column.tip(row)}>{content}</TipCell>;
  return (
    <DataGridCell className="att-cell">
      {typeof content === 'string' ? (
        <span className="att-line" title={content}>
          {content}
        </span>
      ) : (
        content
      )}
    </DataGridCell>
  );
}

// `rows` come in the order the list opens in, which also decides between equal values.
function sorted<R>(rows: readonly R[], column: Column<R> | undefined, desc: boolean): R[] {
  const value = column?.value;
  if (!value) return [...rows];
  const sign = desc ? -1 : 1;
  return rows
    .map((row) => ({ row, v: value(row) }))
    .sort((a, b) => {
      if (a.v === null || b.v === null) return Number(a.v === null) - Number(b.v === null);
      if (typeof a.v === 'number' && typeof b.v === 'number') return sign * (a.v - b.v);
      return sign * String(a.v).localeCompare(String(b.v), undefined, { numeric: true, sensitivity: 'base' });
    })
    .map(({ row }) => row);
}

// Rows are sorted here; Fluent needs a two-argument compare to make a heading sort.
const keepOrder = (_a: GridRow, _b: GridRow): number => 0;

const BodyRow = memo(function BodyRow({ row, style }: { row: GridRow; style: CSSProperties }) {
  return (
    <DataGridRow<GridRow> className="att-row" data-id={row.item.id} style={style} selectionCell={null}>
      {({ renderCell }) => renderCell(row)}
    </DataGridRow>
  );
});

// Stable: the list draws each row with this function as its component; a new one would mount every row again.
const renderRow: RowRenderer<GridRow> = ({ item }, style) => <BodyRow key={item.item.id} row={item} style={style} />;

export function Grid<R extends GridRow>({
  label,
  rows,
  own,
  action,
  profile,
  selected,
  actions,
  sort,
  onSort,
}: {
  label: string;
  rows: readonly R[];
  own: ReadonlyArray<Column<R>>;
  action?: ActionColumn;
  profile: Profile;
  selected: ContentViewProps['selected'];
  actions: ViewActions;
  sort: Sort | null;
  onSort: (sort: Sort) => void;
}) {
  const { select } = actions;
  const { grid, size, show, listProps, onKeyDownCapture, onFocus } = useVirtualRows(rows.length, ROW_PX);
  const width = Math.max(MIN_PX, size.width);
  const columns = useMemo(() => {
    const all = own as ReadonlyArray<Column<GridRow>>;
    const dropped = width < NARROW_PX ? all.filter((c) => c.minor) : null;
    return columnsFor(firstColumns(profile, select, dropped), all, action, width);
  }, [own, action, profile, select, width]);
  const shown = useMemo(() => {
    const all = [...firstColumns(profile, select, null), ...own] as Array<Column<R>>;
    return sorted(rows, sort ? all.find((c) => c.id === sort.id) : undefined, sort?.desc ?? false);
  }, [rows, sort, own, profile, select]);
  const definitions = useMemo<TableColumnDefinition<GridRow>[]>(
    () =>
      columns.map((c) =>
        createTableColumn<GridRow>({
          columnId: c.id,
          ...(c.value ? { compare: keepOrder } : {}),
          renderHeaderCell: () => (c.id === action?.id ? <span className="sr-only">{c.label}</span> : c.label),
          renderCell: (r) => <Cell row={r} column={c} />,
        }),
      ),
    [columns, action],
  );
  useShowSelected(selected, shown, { grid, show });
  const selectedItems = useMemo(() => new Set<TableRowId>(selected.id === null ? [] : [selected.id]), [selected]);
  // Fluent clears the selection on a click on the selected row: select it again.
  const onSelectionChange: DataGridProps['onSelectionChange'] = (_, data) => {
    const [id] = [...data.selectedItems];
    select(typeof id === 'number' ? id : selected.id);
  };
  const onSortChange: DataGridProps['onSortChange'] = (_, data) => {
    const c = columns.find((x) => x.id === data.sortColumn);
    if (c) onSort({ id: c.id, label: c.label, desc: sort?.id === c.id ? !sort.desc : (c.desc ?? false) });
  };
  return (
    <DataGrid
      ref={grid}
      className="att-grid"
      style={{ '--att-columns': columns.map((c) => `${c.px}px`).join(' '), minWidth: `${MIN_PX}px` } as CSSProperties}
      size="small"
      items={shown as GridRow[]}
      columns={definitions}
      getRowId={(r: GridRow) => r.item.id}
      sortable
      sortState={{ sortColumn: sort?.id, sortDirection: sort?.desc ? 'descending' : 'ascending' }}
      onSortChange={onSortChange}
      selectionMode="single"
      selectedItems={selectedItems}
      onSelectionChange={onSelectionChange}
      focusMode="composite"
      aria-label={label}
      onKeyDownCapture={onKeyDownCapture}
      onFocus={onFocus}
    >
      <DataGridHeader className="att-head">
        <DataGridRow className="att-headrow" selectionCell={null}>
          {({ renderHeaderCell }) => (
            <DataGridHeaderCell className="att-hcell" button={{ className: 'att-hbtn' }}>
              {renderHeaderCell()}
            </DataGridHeaderCell>
          )}
        </DataGridRow>
      </DataGridHeader>
      <DataGridBody<GridRow> itemSize={ROW_PX} height={size.height} listProps={listProps}>
        {renderRow}
      </DataGridBody>
    </DataGrid>
  );
}
