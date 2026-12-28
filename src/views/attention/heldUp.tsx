import {
  Accordion,
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  Caption1,
  MessageBar,
  MessageBarBody,
  Subtitle2,
} from '@fluentui/react-components';
import { useMemo, useState, type ReactNode } from 'react';
import type { Profile } from '../../api/generated/Profile';
import { heldCount, type BlockedRow, type DependencyRow, type HeldUp } from '../blockers/model';
import type { ContentViewProps, ViewActions } from '../contract';
import { shortDate } from '../shared/format';
import { EmptyState, NoMatch } from '../shared/ui';
import { days, late, none, wrapped } from './cells';
import { Grid, OrderNote, type ActionColumn, type Column, type GridRow, type Sort } from './grid';
import { EMPTY, HEADS, HELD, NONE, under } from './text';

const where = (title: string | null): string => (title ? under(title) : NONE);

const BLOCKED: ReadonlyArray<Column<BlockedRow>> = [
  {
    id: 'reason',
    label: HEADS.reason,
    share: 4.4,
    value: (r) => r.item.blocked_reason || null,
    cell: (r) => <span className="att-wrapped">{r.item.blocked_reason || NONE}</span>,
    tip: (r) => [r.item.blocked_reason || NONE],
  },
  {
    id: 'blockedFor',
    label: HEADS.blockedFor,
    share: 1.8,
    value: (r) => r.age,
    cell: (r) => days(r.age),
    desc: true,
  },
  {
    id: 'parent',
    label: HEADS.parent,
    share: 2.4,
    value: (r) => r.parentTitle,
    cell: (r) => wrapped(where(r.parentTitle)),
    minor: (r) => r.parentTitle,
  },
  {
    id: 'below',
    label: HEADS.below,
    share: 1.5,
    value: (r) => r.openBelow,
    cell: (r) => r.openBelow || none('0'),
    desc: true,
    minor: (r) => r.openBelow,
  },
];

const dependencyColumns = (asOf: string): ReadonlyArray<Column<DependencyRow>> => [
  {
    id: 'owner',
    label: HEADS.owner,
    share: 3,
    value: (r) => r.item.external_owner || null,
    cell: (r) => r.item.external_owner || none(),
  },
  { id: 'openFor', label: HEADS.openFor, share: 1.6, value: (r) => r.age, cell: (r) => days(r.age), desc: true },
  {
    id: 'target',
    label: HEADS.target,
    share: 1.9,
    value: (r) => r.late?.due ?? r.item.target,
    cell: (r) =>
      r.late ? (
        <span className="att-two">
          <span>{late(shortDate(r.late.due, asOf))}</span>
          {r.late.sprint !== null && <span className="att-line att-type">{r.late.sprint}</span>}
        </span>
      ) : r.item.target === null ? (
        none()
      ) : (
        shortDate(r.item.target, asOf)
      ),
  },
  {
    id: 'parent',
    label: HEADS.parent,
    share: 2.9,
    value: (r) => r.parentTitle,
    cell: (r) => (
      <span className="att-two">
        <span className="att-line" title={where(r.parentTitle)}>
          {where(r.parentTitle)}
        </span>
        {r.affects > 0 && <span className="att-line att-type">{HELD.others(r.affects)}</span>}
      </span>
    ),
    minor: (r) =>
      [r.parentTitle, ...(r.affects > 0 ? [HELD.others(r.affects)] : [])].filter((t) => t !== null).join(', ') || null,
  },
];

interface Props {
  held: HeldUp;
  // Includes snoozed rows so an empty table can tell "all snoozed" from "nothing here".
  before: HeldUp;
  shown: (id: number) => boolean;
  profile: Profile;
  selected: ContentViewProps['selected'];
  actions: ViewActions;
  action: ActionColumn;
  asOf: string;
}

export function shownHeld(held: HeldUp, shown: (id: number) => boolean): HeldUp {
  const keep = (r: { item: { id: number } }): boolean => shown(r.item.id);
  return {
    ...held,
    blocked: held.blocked.filter(keep),
    open: held.open.filter(keep),
    closed: held.closed.filter(keep),
  };
}

// One table with its own order, named above it.
function HeldTable<R extends GridRow>({
  title,
  ...grid
}: { title?: string } & Omit<Parameters<typeof Grid<R>>[0], 'sort' | 'onSort'>) {
  const [sort, setSort] = useState<Sort | null>(null);
  return (
    <>
      <div className="att-h">
        {title !== undefined && <Subtitle2 as="h3">{title}</Subtitle2>}
        <OrderNote order={HELD.order} sort={sort} onReset={() => setSort(null)} />
      </div>
      <Grid {...grid} sort={sort} onSort={setSort} />
    </>
  );
}

export function HeldUpTables({ held: all, before, shown, profile, selected, actions, action, asOf }: Props) {
  const held = useMemo(() => shownHeld(all, shown), [all, shown]);
  const common = { profile, selected, actions, action };
  const dependencies = useMemo(() => dependencyColumns(asOf), [asOf]);
  const guide = (text: string): ReactNode => (
    <MessageBar intent="info" className="att-guide">
      <MessageBarBody>{text}</MessageBarBody>
    </MessageBar>
  );
  const empty = (key: 'blocked' | 'open', text: string): ReactNode => {
    if (all[key].length > 0) return <NoMatch actions={actions} />;
    return <EmptyState text={before[key].some((r) => shown(r.item.id)) ? EMPTY.asleep : text} />;
  };
  const titleOf = (text: string, n: number): string => `${text} (${n})`;
  const heading = (text: string): ReactNode => (
    <div className="att-h">
      <Subtitle2 as="h3">{titleOf(text, 0)}</Subtitle2>
    </div>
  );
  if (!all.hasBlocked && !all.hasDeps) return guide(HELD.guideBoth);
  const { both } = heldCount(held);
  return (
    <>
      {both > 0 && (
        <Caption1 as="p" className="att-note">
          {HELD.both(both)}
        </Caption1>
      )}
      {held.blocked.length > 0 ? (
        <HeldTable
          title={titleOf(HELD.blocked, held.blocked.length)}
          label={HELD.blocked}
          rows={held.blocked}
          own={BLOCKED}
          {...common}
        />
      ) : (
        <>
          {heading(HELD.blocked)}
          {all.hasBlocked ? empty('blocked', HELD.noBlocked) : guide(HELD.guideBlocked)}
        </>
      )}
      {held.open.length > 0 ? (
        <HeldTable
          title={titleOf(HELD.dependencies, held.open.length)}
          label={HELD.dependencies}
          rows={held.open}
          own={dependencies}
          {...common}
        />
      ) : (
        <>
          {heading(HELD.dependencies)}
          {all.hasDeps ? empty('open', HELD.noDeps) : guide(HELD.guideDeps)}
        </>
      )}
      {held.closed.length > 0 && (
        <Accordion collapsible className="att-closed">
          <AccordionItem value="closed">
            <AccordionHeader size="small">{HELD.closed(held.closed.length)}</AccordionHeader>
            <AccordionPanel>
              <HeldTable
                label={HELD.closedLabel}
                rows={held.closed}
                own={dependencies}
                {...common}
                action={undefined}
              />
            </AccordionPanel>
          </AccordionItem>
        </Accordion>
      )}
    </>
  );
}
