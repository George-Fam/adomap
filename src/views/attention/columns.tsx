import type { ReactNode } from 'react';
import type { WorkItem } from '../../api/generated/WorkItem';
import { daysSince, descendantsIn, isDone } from '../../domain/workspace';
import { eventDay, isoDay, plural } from '../shared/format';
import type { Column } from './grid';
import type { Attention, ReasonKey, Row } from './rank';
import { HEADS, NONE, NO_POINTS, TARGET_DATE, under, WHY } from './text';

type Facts = Pick<Attention, 'kids' | 'sprints'> & { byId: ReadonlyMap<number, WorkItem>; asOf: string };

const none = (text = NONE): ReactNode => <span className="att-muted">{text}</span>;
const strong = (text: string): ReactNode => <b className="att-late">{text}</b>;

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

// The shares of one filter add up to 9, like REASONS: the first four columns then keep their place.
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
  const days = (n: number | null): ReactNode => (n === null ? none() : plural(n, 'day'));
  const reason = (r: Row): string => r.reasons.find((x) => x.key === key)?.text ?? '';

  const assignee = (share: number) => col('assignee', share, (r) => r.item.assignee || none());
  const sprint = (share: number) => col('sprint', share, (r) => sprints.get(r.item.iteration)?.name ?? none());
  const priority = (share: number) => col('priority', share, (r) => r.item.priority ?? none());
  const pointsLeft = (share: number) =>
    col('left', share, (r) => {
      const n = left(r.item);
      return n === null ? none(NO_POINTS) : `${n} pt`;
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
        col('due', 3, ({ late }) => (
          <span>
            {isoDay(late?.due)}
            <span className="att-type">{late?.sprint ?? TARGET_DATE}</span>
          </span>
        )),
        col('lateBy', 1.8, (r) => strong(plural(amount(r), 'day'))),
        pointsLeft(1.8),
        assignee(2.4),
      ];
    case 'stale':
      return [col('unchanged', 2, (r) => strong(plural(amount(r), 'day'))), inState(2.2), assignee(2.8), sprint(2)];
    case 'noEstimate':
      return [below(2), sprint(2.2), priority(1.6), assignee(3.2)];
    case 'orphan':
      return [parent(2.6), sprint(2), priority(1.6), assignee(2.8)];
    case 'doneLate':
      return [
        sprint(2),
        col('closed', 2.2, (r) => eventDay(r.item.closed)),
        col('lateBy', 1.8, (r) => strong(plural(amount(r), 'day'))),
        assignee(3),
      ];
    case 'mismatch':
      return [col('disagree', 4.4, reason), below(1.8), assignee(2.8)];
    case 'blockedNoReason':
      return [inState(2.4), parent(3.8), assignee(2.8)];
    case 'notStarted':
    case 'noOwner':
      return [sprint(2.4), priority(1.6), pointsLeft(2), parent(3)];
    case 'next':
      return [priority(1.8), pointsLeft(2.2), assignee(2.8), parent(2.2)];
    default:
      return [REASONS];
  }
}
