import { ProgressBar } from '@fluentui/react-components';
import type { ReactNode } from 'react';
import type { WorkItem } from '../../api/generated/WorkItem';
import { formatNumber } from '../../domain/pace/stats';
import { daysSince, descendantsIn, isDone } from '../../domain/workspace';
import type { Snooze } from '../../state/projectPrefs';
import { shortEventDay, plural, shortDate } from '../shared/format';
import { days, late, none } from './cells';
import type { Column } from './grid';
import { percent, progress, type Progress } from './model';
import type { Attention, ReasonKey, Row } from './rank';
import { HEADS, NEARLY, NO_POINTS, SNOOZE, TARGET_DATE, under, WHY } from './text';

type Facts = Pick<Attention, 'kids' | 'sprints'> & { byId: ReadonlyMap<number, WorkItem>; asOf: string };

export const REASONS: Column<Row> = {
  id: 'why',
  label: WHY,
  share: 9,
  cell: (r) => (
    <span className="att-reasons">
      {r.reasons.map((x) => (
        <span key={x.key} className={`att-reason is-${x.key}`}>
          {x.text}
        </span>
      ))}
    </span>
  ),
};

export function snoozedColumns(snoozes: ReadonlyMap<number, Snooze>, now: string): Column<Row>[] {
  return [
    {
      id: 'whyBefore',
      label: SNOOZE.whyBefore,
      share: 4.4,
      cell: (r) => (r.reasons.length > 0 ? REASONS.cell(r) : none(SNOOZE.noReason)),
    },
    {
      id: 'back',
      label: SNOOZE.back,
      share: 2.4,
      cell: (r) => {
        const s = snoozes.get(r.item.id);
        if (!s) return none();
        if (s.kind === 'change') return SNOOZE.onChange;
        return (
          <span>
            {shortEventDay(s.until, now)}
            <span className="att-type">{SNOOZE.kinds[s.kind]}</span>
          </span>
        );
      },
    },
  ];
}

function Done({ progress: p }: { progress: Progress | null }) {
  const n = p ? percent(p) : 0;
  return (
    <span className="att-done">
      <b>{`${n}%`}</b>
      <ProgressBar value={n / 100} color="success" thickness="large" aria-hidden />
    </span>
  );
}

const LEFT = 3;

function Left({ items }: { items: readonly WorkItem[] }) {
  if (items.length === 0) return none(NEARLY.nothingLeft);
  // Show a 4th item directly instead of replacing it with "and 1 more".
  const shown = items.length > LEFT + 1 ? items.slice(0, LEFT) : items;
  return (
    <span>
      {shown.map((it) => (
        <span key={it.id} className="att-left">
          {`#${it.id} ${it.title}`}
          <span className="att-type">{`${it.state}, ${it.points === null ? NO_POINTS.toLowerCase() : `${formatNumber(it.points)} pt`}`}</span>
        </span>
      ))}
      {items.length > shown.length && <span className="att-type">{NEARLY.more(items.length - shown.length)}</span>}
    </span>
  );
}

// Each filter's column shares must sum to 9 (matching REASONS) so the first four columns stay aligned across filters.
export function ownColumns(key: ReasonKey, facts: Facts): Column<Row>[] {
  const { kids, sprints, byId, asOf } = facts;
  const col = (id: keyof typeof HEADS, share: number, cell: (r: Row) => ReactNode): Column<Row> => ({
    id,
    label: HEADS[id],
    share,
    cell,
  });
  const openBelow = (it: WorkItem): WorkItem[] => descendantsIn(it.id, kids).filter((k) => !isDone(k));
  const left = (it: WorkItem): number | null => {
    if (it.points !== null) return it.points;
    const points = openBelow(it).flatMap((k) => k.points ?? []);
    return points.length > 0 ? points.reduce((a, b) => a + b, 0) : null;
  };
  const amount = (r: Row): number => r.reasons.find((x) => x.key === key)?.amount ?? 0;
  const reason = (r: Row): string => r.reasons.find((x) => x.key === key)?.text ?? '';

  const assignee = (share: number) => col('assignee', share, (r) => r.item.assignee || none());
  const sprint = (share: number) => col('sprint', share, (r) => sprints.get(r.item.iteration)?.name ?? none());
  const priority = (share: number) => col('priority', share, (r) => r.item.priority ?? none());
  const pointsLeft = (share: number) =>
    col('left', share, (r) => {
      const n = left(r.item);
      return n === null ? none(NO_POINTS) : `${formatNumber(n)} pt`;
    });
  const below = (share: number) => col('below', share, (r) => openBelow(r.item).length || none('0'));
  const inState = (share: number) => col('inState', share, (r) => days(daysSince(r.item.state_changed, asOf)));
  const parent = (share: number) =>
    col('parent', share, (r) => {
      const p = r.item.parent === null ? undefined : byId.get(r.item.parent);
      return p ? under(p.title) : none();
    });

  switch (key) {
    case 'late':
      return [
        col('due', 3, (r) => (
          <span>
            {shortDate(r.late?.due, asOf)}
            <span className="att-type">{r.late?.sprint ?? TARGET_DATE}</span>
          </span>
        )),
        col('lateBy', 1.8, (r) => late(plural(amount(r), 'day'))),
        pointsLeft(1.8),
        assignee(2.4),
      ];
    case 'stale':
      return [col('unchanged', 2, (r) => late(plural(amount(r), 'day'))), inState(2.2), assignee(2.8), sprint(2)];
    case 'noEstimate':
      return [below(2), sprint(2.2), priority(1.6), assignee(3.2)];
    case 'orphan':
      return [parent(2.6), sprint(2), priority(1.6), assignee(2.8)];
    case 'doneLate':
      return [
        sprint(2),
        col('closed', 2.2, (r) => shortEventDay(r.item.closed, asOf)),
        col('lateBy', 1.8, (r) => late(plural(amount(r), 'day'))),
        assignee(3),
      ];
    case 'mismatch':
      return [col('disagree', 4.4, reason), below(1.8), assignee(2.8)];
    case 'blockedNoReason':
      return [inState(2.4), parent(3.8), assignee(2.8)];
    case 'notStarted':
    case 'noOwner':
      return [sprint(2.4), priority(1.6), pointsLeft(2), parent(3)];
    case 'nearlyDone':
      return [
        col('done', 1.5, (r) => <Done progress={progress(r.item, kids)} />),
        col('whatIsLeft', 3.5, (r) => <Left items={progress(r.item, kids)?.left ?? []} />),
        col('unchanged', 1.5, (r) => days(daysSince(r.item.changed, asOf))),
        assignee(2.5),
      ];
    case 'next':
      return [priority(1.8), pointsLeft(2.2), assignee(2.8), parent(2.2)];
    default:
      return [REASONS];
  }
}
