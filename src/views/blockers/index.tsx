import type { ComponentChildren } from 'preact';
import { useEffect, useMemo, useRef } from 'preact/hooks';
import '../../styles/blockers.css';
import { cardRows, tellsBlocked } from '../../domain/workspace';
import type { ContentView, ViewActions, ViewContext } from '../contract';
import { blockedRows, dependencyRows, summary, type BlockedRow, type DependencyRow } from './model';
import { isoDay, plural } from '../shared/format';
import { mountContent, useViewHandle, type ViewHandle } from '../shared/preact';
import { Empty, NoMatch } from '../shared/emptyState';

const GUIDE_BLOCKED = 'Mark which states mean blocked in Profile → Blocked states.';
const GUIDE_DEPS = 'Mark which types are external dependencies in Profile → Dependency types.';
const GUIDE_BOTH =
  'Mark which states mean blocked and which types are external dependencies in Profile → Blocked states / Dependency types.';
const BLOCKED_COLS = ['#', 'Title', 'Type', 'Reason', 'Age', 'Where', 'Holds up'];
const DEP_COLS = ['#', 'Title', 'Owner', 'State', 'Age', 'Target', 'What waits on it'];

function days(n: number | null): string {
  return n === null ? 'unknown' : `${n} d`;
}

interface Props {
  ctx: ViewContext;
  actions: ViewActions;
  handle: ViewHandle;
}

function BlockersView({ ctx, actions, handle }: Props) {
  const { visible, sel } = useViewHandle(handle);
  const selected = sel.id;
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
  }, [ctx]);

  // On `sel`, not its id: selecting the same item again scrolls to it again.
  useEffect(() => {
    if (selected === null) return;
    body.current
      ?.querySelector<HTMLElement>(`.blk-row[data-id="${selected}"]`)
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [sel]);

  const filtered = (): boolean => [...cardIds].some((id) => !visible(id));
  const shown = (id: number): boolean => !cardIds.has(id) || visible(id);

  const link = (id: number, label: string) => (
    <button
      type="button"
      class="blk-link"
      onClick={(e) => {
        e.stopPropagation();
        actions.select(id);
      }}
    >
      {label}
    </button>
  );

  const row = (id: number, cells: ComponentChildren[]) => (
    <tr
      key={id}
      class={`blk-row${id === selected ? ' selected' : ''}`}
      tabIndex={0}
      aria-label={`Select item ${id}`}
      data-id={String(id)}
      onClick={() => actions.select(id)}
      onKeyDown={(e) => {
        if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
          e.preventDefault();
          actions.select(id);
        }
      }}
    >
      {cells.map((c, i) => (
        <td key={i}>{c}</td>
      ))}
    </tr>
  );

  const table = (cols: string[], rows: ComponentChildren) => (
    <table class="blk-table">
      <thead>
        <tr>
          {cols.map((c) => (
            <th key={c} scope="col">
              {c}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>{rows}</tbody>
    </table>
  );

  const under = (t: string | null): string => (t ? `under ${t}` : 'None');

  const blockedRow = (r: BlockedRow) =>
    row(r.item.id, [
      link(r.item.id, `#${r.item.id}`),
      r.item.title,
      r.item.item_type,
      r.item.blocked_reason || 'None',
      days(r.age),
      under(r.parentTitle),
      r.holdsUp > 0 ? `${r.holdsUp} open` : '',
    ]);

  const waitsCell = (r: DependencyRow) => {
    const any = !!r.parentTitle || r.waiting.length > 0 || r.affects > 0;
    return (
      <div class="blk-waits">
        {r.parentTitle && <div>{`under ${r.parentTitle}`}</div>}
        {r.waiting.length > 0 && (
          <div>
            {'blocks '}
            {r.waiting.slice(0, 5).map((o, i) => [i > 0 && ', ', link(o.id, `#${o.id}`)])}
            {r.waiting.length > 5 && ` and ${r.waiting.length - 5} more`}
          </div>
        )}
        {r.affects > 0 && <div class="blk-muted">{`affects ${plural(r.affects, 'open item')}`}</div>}
        {!any && 'None'}
      </div>
    );
  };

  const depRow = (r: DependencyRow) =>
    row(r.item.id, [
      link(r.item.id, `#${r.item.id}`),
      r.item.title,
      r.item.external_owner || 'None',
      r.item.state,
      days(r.age),
      <span class={r.late ? 'blk-late' : undefined} title={r.late ? 'Past its target date' : undefined}>
        {isoDay(r.item.target, '')}
      </span>,
      waitsCell(r),
    ]);

  const section = (title: string, count: number, content: ComponentChildren) => (
    <section class="blk-section">
      <h3 class="blk-h">{`${title} (${count})`}</h3>
      {content}
    </section>
  );

  const blocked = blockedAll.filter((r) => shown(r.item.id));
  const open = deps.open.filter((r) => shown(r.item.id));
  const closed = deps.closed.filter((r) => shown(r.item.id));
  const none = !haveBlocked && !haveDeps;

  return (
    <div class="blk-root">
      <p class="blk-summary">{none ? '' : summary(blocked, open.length)}</p>
      <div class="blk-body" ref={body}>
        {none ? (
          <p class="blk-guide">{GUIDE_BOTH}</p>
        ) : (
          <>
            {section(
              'Blocked items',
              blocked.length,
              !haveBlocked ? (
                <p class="blk-guide">{GUIDE_BLOCKED}</p>
              ) : blocked.length === 0 ? (
                filtered() ? (
                  <NoMatch actions={actions} />
                ) : (
                  <Empty text="Nothing is blocked." />
                )
              ) : (
                table(BLOCKED_COLS, blocked.map(blockedRow))
              ),
            )}
            {section(
              'External dependencies',
              open.length,
              !haveDeps ? (
                <p class="blk-guide">{GUIDE_DEPS}</p>
              ) : (
                <>
                  {open.length === 0 ? (
                    filtered() ? (
                      <NoMatch actions={actions} />
                    ) : (
                      <Empty text="No open external dependencies." />
                    )
                  ) : (
                    table(DEP_COLS, open.map(depRow))
                  )}
                  {closed.length > 0 && (
                    <details class="blk-closed">
                      <summary>{`${closed.length} closed`}</summary>
                      {table(DEP_COLS, closed.map(depRow))}
                    </details>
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

export function renderBlockers(container: HTMLElement, ctx: ViewContext, actions: ViewActions): ContentView {
  return mountContent(container, (handle) => <BlockersView ctx={ctx} actions={actions} handle={handle} />);
}
