import type { ComponentChild } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import '../../styles/table.css';
import { isDone } from '../../domain/workspace';
import type { ContentView, ViewActions, ViewContext } from '../contract';
import { nextSort, sortRows, type ColumnKey, type SortState, type TableRow } from './rows';
import { h } from '../shared/dom';
import { stateClasses } from '../shared/helpers';
import { noCardsState, NoMatch } from '../shared/emptyState';
import { cellText, tableColumns, tableRows } from '../../domain/tableModel';
import { tableToCsvTable } from '../../domain/export/csv';
import { exportFileName } from '../../domain/export/files';
import { exportActions } from '../shared/exportActions';
import { Adopted, Frozen, mountContent, useViewHandle, type ViewHandle } from '../shared/preact';

interface Column {
  key: ColumnKey;
  label: string;
  cls: string;
}

const CLS: Record<ColumnKey, string> = {
  id: 'col-id',
  title: 'col-title',
  type: 'col-type',
  group: 'col-group',
  state: 'col-state',
  iteration: 'col-iter',
  assignee: 'col-assignee',
  points: 'col-num',
  priority: 'col-num',
  wave: 'col-wave',
  waits: 'col-waits',
};

interface Props {
  ctx: ViewContext;
  actions: ViewActions;
  rows: TableRow[];
  columns: Column[];
  handle: ViewHandle;
}

/** A row's cells: the same until the data changes, so a filter or a selection does not draw them again. */
function Cells({
  r,
  columns,
  ctx,
  actions,
}: {
  r: TableRow;
  columns: Column[];
  ctx: ViewContext;
  actions: ViewActions;
}) {
  const id = r.item.id;
  return (
    <>
      {columns.map((col) =>
        col.key === 'id' ? (
          <td key={col.key} class={col.cls}>
            <button
              type="button"
              class="tbl-id"
              title="Open in browser"
              onClick={(e) => {
                e.stopPropagation();
                actions.openItem(id);
              }}
            >
              {String(id)}
            </button>
          </td>
        ) : (
          <td
            key={col.key}
            class={col.key === 'state' ? `${col.cls} ${stateClasses(r.item, ctx.profile).join(' ')}` : col.cls}
          >
            {cellText(r, col.key)}
          </td>
        ),
      )}
    </>
  );
}

function Row({
  r,
  cells,
  actions,
  hidden,
  selected,
}: {
  r: TableRow;
  cells: ComponentChild;
  actions: ViewActions;
  hidden: boolean;
  selected: boolean;
}) {
  const id = r.item.id;
  const cls = `${isDone(r.item) ? 'tbl-row done' : 'tbl-row'}${hidden ? ' hidden' : ''}${selected ? ' sel' : ''}`;
  return (
    <tr
      class={cls}
      tabIndex={0}
      aria-selected={selected ? 'true' : 'false'}
      onClick={() => actions.select(id)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          actions.select(id);
        }
      }}
    >
      {cells}
    </tr>
  );
}

function TableView({ ctx, actions, rows, columns, handle }: Props) {
  const { model, profile } = ctx;
  const { visible, sel } = useViewHandle(handle);
  const selected = sel.id;
  const [sort, setSort] = useState<SortState | null>(null);
  const tbody = useRef<HTMLTableSectionElement>(null);
  const sorted = useMemo(() => sortRows(rows, sort), [rows, sort]);
  const cells = useMemo(
    () =>
      new Map(
        rows.map((r) => [
          r.item.id,
          <Frozen>
            <Cells r={r} columns={columns} ctx={ctx} actions={actions} />
          </Frozen>,
        ]),
      ),
    [rows, columns, ctx],
  );
  /** What the export reads at click time: the visible rows, in shown order. */
  const latest = useRef({ sorted, visible });
  latest.current = { sorted, visible };

  // On `sel`, not its id: selecting the same item again scrolls to it again.
  useEffect(() => {
    const at = selected === null ? -1 : latest.current.sorted.findIndex((r) => r.item.id === selected);
    if (at >= 0) tbody.current?.children[at]?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  const shown = rows.reduce((n, r) => n + (visible(r.item.id) ? 1 : 0), 0);
  return (
    <div class="tbl-root">
      <div class="tbl-count">
        <span role="status">{`${shown} of ${rows.length} cards`}</span>
        <Adopted
          cls="export-actions"
          make={() =>
            exportActions(
              {
                table: () =>
                  tableToCsvTable(
                    tableColumns(model, profile),
                    latest.current.sorted.filter((r) => latest.current.visible(r.item.id)),
                  ),
                fileName: () => exportFileName(ctx.projectName, 'table', new Date()),
              },
              'chart-toggle',
            )
          }
        />
      </div>
      {shown === 0 && <NoMatch actions={actions} />}
      <div class="tbl-scroll">
        <table class="tbl">
          <thead>
            <tr>
              {columns.map((col) => (
                <th
                  key={col.key}
                  class={col.cls}
                  scope="col"
                  aria-sort={
                    sort !== null && sort.key === col.key
                      ? sort.dir === 'asc'
                        ? 'ascending'
                        : 'descending'
                      : undefined
                  }
                >
                  <button type="button" class="tbl-sort" onClick={() => setSort((s) => nextSort(s, col.key))}>
                    {col.label}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody ref={tbody}>
            {sorted.map((r) => (
              <Row
                key={r.item.id}
                r={r}
                cells={cells.get(r.item.id)}
                actions={actions}
                hidden={!visible(r.item.id)}
                selected={r.item.id === selected}
              />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function renderTable(container: HTMLElement, ctx: ViewContext, actions: ViewActions): ContentView {
  const { model, profile } = ctx;
  const rows: TableRow[] = tableRows(model, ctx.links);
  const columns: Column[] = tableColumns(model, profile).map((c) => ({ ...c, cls: CLS[c.key] }));

  if (rows.length === 0) {
    container.replaceChildren(h('div', { class: 'tbl-root' }, noCardsState(ctx, actions)));
    return { setFilter: () => undefined, setSelected: () => undefined, destroy: () => undefined };
  }

  return mountContent(container, (handle) => (
    <TableView ctx={ctx} actions={actions} rows={rows} columns={columns} handle={handle} />
  ));
}
