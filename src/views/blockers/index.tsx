import {
  Accordion,
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  Body1Strong,
  createTableColumn,
  DataGrid,
  DataGridBody,
  DataGridCell,
  DataGridHeader,
  DataGridHeaderCell,
  DataGridRow,
  Link,
  MessageBar,
  MessageBarBody,
  Subtitle2,
  TableCellLayout,
  type DataGridProps,
  type TableColumnDefinition,
  type TableColumnSizingOptions,
  type TableRowId,
} from '@fluentui/react-components';
import { memo, useEffect, useMemo, useRef, type ReactNode } from 'react';
import '../../styles/blockers.css';
import type { WorkItem } from '../../api/generated/WorkItem';
import { cardRows, tellsBlocked } from '../../domain/workspace';
import type { ContentViewProps, ViewActions } from '../contract';
import { blockedRows, dependencyRows, summary, type BlockedRow, type DependencyRow } from './model';
import { isoDay, plural } from '../shared/format';
import { EmptyState, NoMatch, StateBadge } from '../shared/ui';

const GUIDE_BLOCKED = 'Mark which states mean blocked in Profile → Blocked states.';
const GUIDE_DEPS = 'Mark which types are external dependencies in Profile → Dependency types.';
const GUIDE_BOTH =
  'Mark which states mean blocked and which types are external dependencies in Profile → Blocked states / Dependency types.';

function days(n: number | null): string {
  return n === null ? 'unknown' : `${n} d`;
}

type Row = { item: WorkItem };

/** A column: its header, its width and its cell. */
interface Col<R> {
  id: string;
  label: string;
  width: number;
  cell: (r: R) => ReactNode;
}

const text = (s: string): ReactNode => (
  <TableCellLayout truncate title={s}>
    {s}
  </TableCellLayout>
);

function Guide({ text: t }: { text: string }) {
  return (
    <MessageBar intent="info" className="blk-guide">
      <MessageBarBody>{t}</MessageBarBody>
    </MessageBar>
  );
}

/** One grid row, the same until the data changes (the grid marks the selection itself). */
const GridRow = memo(function GridRow({ r }: { r: Row }) {
  return (
    <DataGridRow<Row> className="blk-row" data-id={r.item.id} selectionCell={null}>
      {({ renderCell }) => <DataGridCell className="blk-cell">{renderCell(r)}</DataGridCell>}
    </DataGridRow>
  );
});

/** Rows in a grid: a click or Space on a row selects its item; the links inside select theirs. */
function Grid<R extends Row>({
  label,
  rows,
  cols,
  selected,
  actions,
}: {
  label: string;
  rows: R[];
  cols: Col<R>[];
  selected: { id: number | null };
  actions: ViewActions;
}) {
  const columns = useMemo<TableColumnDefinition<Row>[]>(
    () =>
      cols.map((c) =>
        createTableColumn<Row>({ columnId: c.id, renderHeaderCell: () => c.label, renderCell: (r) => c.cell(r as R) }),
      ),
    [cols],
  );
  const sizing = useMemo<TableColumnSizingOptions>(
    () => Object.fromEntries(cols.map((c) => [c.id, { idealWidth: c.width, defaultWidth: c.width, minWidth: 48 }])),
    [cols],
  );
  const selectedItems = useMemo(() => new Set<TableRowId>(selected.id === null ? [] : [selected.id]), [selected]);
  const onSelectionChange: DataGridProps['onSelectionChange'] = (_, data) => {
    const [id] = [...data.selectedItems];
    actions.select(typeof id === 'number' ? id : selected.id);
  };
  return (
    <DataGrid
      className="blk-table"
      size="small"
      items={rows}
      columns={columns}
      getRowId={(r: Row) => r.item.id}
      selectionMode="single"
      selectedItems={selectedItems}
      onSelectionChange={onSelectionChange}
      focusMode="composite"
      resizableColumns
      // The rows render no selection cell: no width is kept for one.
      containerWidthOffset={0}
      columnSizingOptions={sizing}
      aria-label={label}
    >
      <DataGridHeader>
        <DataGridRow selectionCell={null}>
          {({ renderHeaderCell }) => (
            <DataGridHeaderCell className="blk-hcell">{renderHeaderCell()}</DataGridHeaderCell>
          )}
        </DataGridRow>
      </DataGridHeader>
      <DataGridBody<Row>>{({ item }) => <GridRow key={item.item.id} r={item} />}</DataGridBody>
    </DataGrid>
  );
}

/** Blocked items and external dependencies, with what each holds up. */
export function BlockersView({ ctx, actions, visible, selected }: ContentViewProps) {
  const body = useRef<HTMLDivElement>(null);

  const { cardIds, haveBlocked, haveDeps, blockedAll, deps } = useMemo(() => {
    const cardIds = new Set(cardRows(ctx.model).map((r) => r.item.id));
    const inp = { byId: ctx.byId, profile: ctx.profile, links: ctx.links, asOf: ctx.asOf, cardIds };
    const haveBlocked = tellsBlocked(ctx.profile);
    const haveDeps = ctx.profile.dependency_types.length > 0;
    return {
      cardIds,
      haveBlocked,
      haveDeps,
      blockedAll: haveBlocked ? blockedRows(inp) : [],
      deps: haveDeps ? dependencyRows(inp) : { open: [], closed: [] },
    };
  }, [ctx.model, ctx.byId, ctx.profile, ctx.links, ctx.asOf]);

  // On `selected`, not its id: selecting the same item again scrolls to it again.
  useEffect(() => {
    if (selected.id === null) return;
    body.current
      ?.querySelector<HTMLElement>(`.blk-row[data-id="${selected.id}"]`)
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selected]);

  const { blockedCols, depCols } = useMemo(() => {
    const link = (id: number, label: string) => (
      <Link
        as="button"
        onClick={(e) => {
          e.stopPropagation();
          actions.select(id);
        }}
      >
        {label}
      </Link>
    );
    const under = (t: string | null): string => (t ? `under ${t}` : 'None');
    const blockedCols: Col<BlockedRow>[] = [
      { id: 'id', label: '#', width: 64, cell: (r) => link(r.item.id, `#${r.item.id}`) },
      { id: 'title', label: 'Title', width: 280, cell: (r) => text(r.item.title) },
      { id: 'type', label: 'Type', width: 120, cell: (r) => text(r.item.item_type) },
      { id: 'reason', label: 'Reason', width: 200, cell: (r) => text(r.item.blocked_reason || 'None') },
      { id: 'age', label: 'Age', width: 80, cell: (r) => days(r.age) },
      { id: 'where', label: 'Where', width: 220, cell: (r) => text(under(r.parentTitle)) },
      { id: 'holds', label: 'Holds up', width: 100, cell: (r) => (r.holdsUp > 0 ? `${r.holdsUp} open` : '') },
    ];
    const waits = (r: DependencyRow) => {
      const any = !!r.parentTitle || r.waiting.length > 0 || r.affects > 0;
      return (
        <div className="blk-waits">
          {r.parentTitle && <div>{`under ${r.parentTitle}`}</div>}
          {r.waiting.length > 0 && (
            <div>
              {'blocks '}
              {r.waiting.slice(0, 5).map((o, i) => [i > 0 && ', ', <span key={o.id}>{link(o.id, `#${o.id}`)}</span>])}
              {r.waiting.length > 5 && ` and ${r.waiting.length - 5} more`}
            </div>
          )}
          {r.affects > 0 && <div className="blk-muted">{`affects ${plural(r.affects, 'open item')}`}</div>}
          {!any && 'None'}
        </div>
      );
    };
    const depCols: Col<DependencyRow>[] = [
      { id: 'id', label: '#', width: 64, cell: (r) => link(r.item.id, `#${r.item.id}`) },
      { id: 'title', label: 'Title', width: 260, cell: (r) => text(r.item.title) },
      { id: 'owner', label: 'Owner', width: 150, cell: (r) => text(r.item.external_owner || 'None') },
      { id: 'state', label: 'State', width: 120, cell: (r) => <StateBadge item={r.item} profile={ctx.profile} /> },
      { id: 'age', label: 'Age', width: 80, cell: (r) => days(r.age) },
      {
        id: 'target',
        label: 'Target',
        width: 110,
        cell: (r) => (
          <span className={r.late ? 'blk-late' : undefined} title={r.late ? 'Past its target date' : undefined}>
            {isoDay(r.item.target, '')}
          </span>
        ),
      },
      { id: 'waits', label: 'What waits on it', width: 260, cell: waits },
    ];
    return { blockedCols, depCols };
  }, [actions, ctx.profile]);

  const filtered = (): boolean => [...cardIds].some((id) => !visible(id));
  const shown = (id: number): boolean => !cardIds.has(id) || visible(id);

  const section = (title: string, count: number, content: ReactNode) => (
    <section className="blk-section">
      <Subtitle2 as="h3" className="blk-h">{`${title} (${count})`}</Subtitle2>
      {content}
    </section>
  );

  const blocked = blockedAll.filter((r) => shown(r.item.id));
  const open = deps.open.filter((r) => shown(r.item.id));
  const closed = deps.closed.filter((r) => shown(r.item.id));
  const none = !haveBlocked && !haveDeps;

  return (
    <div className="blk-root">
      <Body1Strong as="p" className="blk-summary">
        {none ? '' : summary(blocked, open.length)}
      </Body1Strong>
      <div className="blk-body" ref={body}>
        {none ? (
          <Guide text={GUIDE_BOTH} />
        ) : (
          <>
            {section(
              'Blocked items',
              blocked.length,
              !haveBlocked ? (
                <Guide text={GUIDE_BLOCKED} />
              ) : blocked.length === 0 ? (
                filtered() ? (
                  <NoMatch actions={actions} />
                ) : (
                  <EmptyState text="Nothing is blocked." />
                )
              ) : (
                <Grid label="Blocked items" rows={blocked} cols={blockedCols} selected={selected} actions={actions} />
              ),
            )}
            {section(
              'External dependencies',
              open.length,
              !haveDeps ? (
                <Guide text={GUIDE_DEPS} />
              ) : (
                <>
                  {open.length === 0 ? (
                    filtered() ? (
                      <NoMatch actions={actions} />
                    ) : (
                      <EmptyState text="No open external dependencies." />
                    )
                  ) : (
                    <Grid
                      label="External dependencies"
                      rows={open}
                      cols={depCols}
                      selected={selected}
                      actions={actions}
                    />
                  )}
                  {closed.length > 0 && (
                    <Accordion collapsible className="blk-closed">
                      <AccordionItem value="closed">
                        <AccordionHeader size="small">{`${closed.length} closed`}</AccordionHeader>
                        <AccordionPanel>
                          <Grid
                            label="Closed external dependencies"
                            rows={closed}
                            cols={depCols}
                            selected={selected}
                            actions={actions}
                          />
                        </AccordionPanel>
                      </AccordionItem>
                    </Accordion>
                  )}
                </>
              ),
            )}
          </>
        )}
      </div>
    </div>
  );
}
