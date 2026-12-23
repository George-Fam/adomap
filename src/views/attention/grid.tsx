import {
  Button,
  createTableColumn,
  DataGrid,
  DataGridBody,
  DataGridCell,
  DataGridHeader,
  DataGridHeaderCell,
  DataGridRow,
  Link,
  type DataGridProps,
  type TableColumnDefinition,
  type TableRowId,
} from '@fluentui/react-components';
import { memo, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { ViewActions } from '../contract';
import { StateBadge } from '../shared/ui';
import { COLUMNS, moreRows } from './text';

export interface GridRow {
  item: WorkItem;
  waiting: number[];
}

export type ActionColumn = Omit<Column<GridRow>, 'share'>;

export interface Column<R> {
  id: string;
  label: string;
  share: number;
  cell: (row: R) => ReactNode;
}

// Every row is drawn, so a long list is drawn in steps.
const STEP = 100;
const LINKS = 3;

function Waiting({ ids, select }: { ids: number[]; select: ViewActions['select'] }) {
  if (ids.length === 0) return <span className="att-muted">0</span>;
  return (
    <span>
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

function firstColumns(profile: Profile, select: ViewActions['select']): Array<Omit<Column<GridRow>, 'share'>> {
  return [
    { id: 'id', label: '#', cell: (r) => <span className="att-muted">{`#${r.item.id}`}</span> },
    {
      id: 'item',
      label: COLUMNS.item,
      cell: (r) => (
        <span>
          {r.item.title}
          <span className="att-type">{r.item.item_type}</span>
        </span>
      ),
    },
    { id: 'state', label: COLUMNS.state, cell: (r) => <StateBadge item={r.item} profile={profile} /> },
    { id: 'waiting', label: COLUMNS.waiting, cell: (r) => <Waiting ids={r.waiting} select={select} /> },
  ];
}

const BodyRow = memo(function BodyRow({ row }: { row: GridRow }) {
  return (
    <DataGridRow<GridRow> className="att-row" data-id={row.item.id} selectionCell={null}>
      {({ renderCell }) => <DataGridCell className="att-cell">{renderCell(row)}</DataGridCell>}
    </DataGridRow>
  );
});

export function Grid<R extends GridRow>({
  label,
  rows,
  own,
  action,
  profile,
  selected,
  actions,
}: {
  label: string;
  rows: readonly R[];
  own: ReadonlyArray<Column<R>>;
  action?: ActionColumn;
  profile: Profile;
  selected: number | null;
  actions: ViewActions;
}) {
  const { select } = actions;
  const [limit, setLimit] = useState(STEP);
  const at = selected === null ? -1 : rows.findIndex((r) => r.item.id === selected);
  const count = Math.max(limit, at + 1);
  const shown = useMemo(() => rows.slice(0, count), [rows, count]);
  const columns = useMemo<TableColumnDefinition<GridRow>[]>(
    () =>
      [...firstColumns(profile, select), ...own, ...(action ? [action] : [])].map((c) =>
        createTableColumn<GridRow>({
          columnId: c.id,
          renderHeaderCell: () => (c === action ? <span className="sr-only">{c.label}</span> : c.label),
          renderCell: (r) => c.cell(r as R),
        }),
      ),
    [own, action, profile, select],
  );
  const selectedItems = useMemo(() => new Set<TableRowId>(selected === null ? [] : [selected]), [selected]);
  // Fluent clears the selection on a click on the selected row: select it again.
  const onSelectionChange: DataGridProps['onSelectionChange'] = (_, data) => {
    const [id] = [...data.selectedItems];
    select(typeof id === 'number' ? id : selected);
  };
  return (
    <>
      <DataGrid
        className="att-grid"
        style={{ '--att-own': own.map((c) => `minmax(0, ${c.share}fr)`).join(' ') } as CSSProperties}
        size="small"
        items={shown as GridRow[]}
        columns={columns}
        getRowId={(r: GridRow) => r.item.id}
        selectionMode="single"
        selectedItems={selectedItems}
        onSelectionChange={onSelectionChange}
        focusMode="composite"
        aria-label={label}
      >
        <DataGridHeader>
          <DataGridRow className="att-headrow" selectionCell={null}>
            {({ renderHeaderCell }) => (
              <DataGridHeaderCell className="att-hcell">{renderHeaderCell()}</DataGridHeaderCell>
            )}
          </DataGridRow>
        </DataGridHeader>
        <DataGridBody<GridRow>>{({ item }) => <BodyRow key={item.item.id} row={item} />}</DataGridBody>
      </DataGrid>
      {rows.length > count && (
        <Button size="small" className="att-more" onClick={() => setLimit(count + STEP)}>
          {moreRows(Math.min(STEP, rows.length - count), rows.length - count)}
        </Button>
      )}
    </>
  );
}
