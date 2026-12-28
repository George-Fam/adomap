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
import { useMemo, type ReactNode } from 'react';
import type { Profile } from '../../api/generated/Profile';
import { heldCount, type BlockedRow, type DependencyRow, type HeldUp } from '../blockers/model';
import type { ViewActions } from '../contract';
import { shortDate } from '../shared/format';
import { EmptyState, NoMatch } from '../shared/ui';
import { days, late, none } from './cells';
import { Grid, type ActionColumn, type Column } from './grid';
import { EMPTY, HEADS, HELD, NONE, under } from './text';

const where = (title: string | null): string => (title ? under(title) : NONE);

// Column shares in each table add up to 9, matching every other Attention filter.
const BLOCKED: ReadonlyArray<Column<BlockedRow>> = [
  { id: 'reason', label: HEADS.reason, share: 3.4, cell: (r) => r.item.blocked_reason || none() },
  { id: 'blockedFor', label: HEADS.blockedFor, share: 1.7, cell: (r) => days(r.age) },
  { id: 'parent', label: HEADS.parent, share: 2.4, cell: (r) => where(r.parentTitle) },
  { id: 'below', label: HEADS.below, share: 1.5, cell: (r) => r.openBelow || none('0') },
];

const dependencyColumns = (asOf: string): ReadonlyArray<Column<DependencyRow>> => [
  { id: 'owner', label: HEADS.owner, share: 2.6, cell: (r) => r.item.external_owner || none() },
  { id: 'openFor', label: HEADS.openFor, share: 1.6, cell: (r) => days(r.age) },
  {
    id: 'target',
    label: HEADS.target,
    share: 1.9,
    cell: (r) =>
      r.late ? (
        <span>
          {late(shortDate(r.late.due, asOf))}
          {r.late.sprint !== null && <span className="att-type">{r.late.sprint}</span>}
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
    cell: (r) => (
      <span>
        {where(r.parentTitle)}
        {r.affects > 0 && <span className="att-type">{HELD.others(r.affects)}</span>}
      </span>
    ),
  },
];

interface Props {
  held: HeldUp;
  // Includes snoozed rows so an empty table can tell "all snoozed" from "nothing here".
  before: HeldUp;
  shown: (id: number) => boolean;
  profile: Profile;
  selected: number | null;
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
  const heading = (text: string, n: number): ReactNode => (
    <Subtitle2 as="h3" className="att-h">{`${text} (${n})`}</Subtitle2>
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
      {heading(HELD.blocked, held.blocked.length)}
      {!all.hasBlocked ? (
        guide(HELD.guideBlocked)
      ) : held.blocked.length > 0 ? (
        <Grid label={HELD.blocked} rows={held.blocked} own={BLOCKED} {...common} />
      ) : (
        empty('blocked', HELD.noBlocked)
      )}
      {heading(HELD.dependencies, held.open.length)}
      {!all.hasDeps ? (
        guide(HELD.guideDeps)
      ) : held.open.length > 0 ? (
        <Grid label={HELD.dependencies} rows={held.open} own={dependencies} {...common} />
      ) : (
        empty('open', HELD.noDeps)
      )}
      {held.closed.length > 0 && (
        <Accordion collapsible className="att-closed">
          <AccordionItem value="closed">
            <AccordionHeader size="small">{HELD.closed(held.closed.length)}</AccordionHeader>
            <AccordionPanel>
              <Grid label={HELD.closedLabel} rows={held.closed} own={dependencies} {...common} action={undefined} />
            </AccordionPanel>
          </AccordionItem>
        </Accordion>
      )}
    </>
  );
}
