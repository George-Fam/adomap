import { ProgressBar } from '@fluentui/react-components';
import type { ReactNode } from 'react';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { ShareScope } from '../../domain/pace/progress';
import { formatNumber } from '../../domain/pace/stats';
import { daysSince, descendantsIn, isDone } from '../../domain/workspace';
import type { Snooze } from '../../state/projectPrefs';
import { shortEventDay, plural, shortDate } from '../shared/format';
import { days, late, none, wrapped } from './cells';
import type { Column } from './grid';
import { percent, progress, type Progress } from './model';
import { URGENT, urgency, type Attention, type ReasonKey, type Row } from './rank';
import { HEADS, NEARLY, NO_POINTS, SNOOZE, TARGET_DATE, under, WHY } from './text';

type Facts = Pick<Attention, 'kids' | 'sprints'> & { byId: ReadonlyMap<number, WorkItem>; asOf: string } & ShareScope;

export const REASONS = {
  id: 'why',
  label: WHY,
  share: 9,
  value: urgency,
  parts: ({ reasons }: Row) => ({ list: reasons, warn: reasons[0] !== undefined && URGENT.includes(reasons[0].key) }),
} satisfies Column<Row>;

export function snoozedColumns(snoozes: ReadonlyMap<number, Snooze>, now: string): Column<Row>[] {
  return [
    {
      ...REASONS,
      label: SNOOZE.whyBefore,
      share: 4.4,
      parts: (r) => (r.reasons.length > 0 ? REASONS.parts(r) : { list: [{ text: SNOOZE.noReason }], warn: false }),
    },
    {
      id: 'back',
      label: SNOOZE.back,
      share: 2.4,
      value: (r) => snoozes.get(r.item.id)?.until ?? null,
      cell: (r) => {
        const s = snoozes.get(r.item.id);
        if (!s) return none();
        if (s.kind === 'change') return SNOOZE.onChange;
        return (
          <span className="att-two">
            <span className="att-line">{shortEventDay(s.until, now)}</span>
            <span className="att-type att-line">{SNOOZE.kinds[s.kind]}</span>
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

const leftText = (it: WorkItem): string =>
  `#${it.id} ${it.title} (${it.state}, ${it.points === null ? NO_POINTS.toLowerCase() : `${formatNumber(it.points)} pt`})`;

export function ownColumns(key: ReasonKey, facts: Facts): Column<Row>[] {
  const { kids, sprints, byId, asOf } = facts;
  type Extra = Pick<Column<Row>, 'desc' | 'minor'>;
  const col = (
    id: keyof typeof HEADS,
    share: number,
    value: NonNullable<Column<Row>['value']>,
    cell: (r: Row) => ReactNode,
    extra?: Extra,
  ): Column<Row> => ({ id, label: HEADS[id], share, value, cell, ...extra });
  const openBelow = (it: WorkItem): WorkItem[] => descendantsIn(it.id, kids).filter((k) => !isDone(k));
  const left = (it: WorkItem): number | null => {
    if (it.points !== null) return it.points;
    const points = openBelow(it).flatMap((k) => k.points ?? []);
    return points.length > 0 ? points.reduce((a, b) => a + b, 0) : null;
  };
  const amount = (r: Row): number => r.reasons.find((x) => x.key === key)?.amount ?? 0;
  const reason = (r: Row): string => r.reasons.find((x) => x.key === key)?.text ?? '';

  const inSprint = (r: Row): string | null => sprints.get(r.item.iteration)?.name ?? null;
  const sprint = (share: number) => col('sprint', share, inSprint, (r) => inSprint(r) ?? none(), { minor: inSprint });
  const priority = (share: number) =>
    col(
      'priority',
      share,
      (r) => r.item.priority,
      (r) => r.item.priority ?? none(),
    );
  const pointsLeft = (share: number) =>
    col(
      'left',
      share,
      (r) => left(r.item),
      (r) => {
        const n = left(r.item);
        return n === null ? none(NO_POINTS) : `${formatNumber(n)} pt`;
      },
      { desc: true },
    );
  const below = (share: number) => {
    const count = (r: Row): number => openBelow(r.item).length;
    return col('below', share, count, (r) => count(r) || none('0'), { desc: true });
  };
  const since = (id: 'inState' | 'unchanged', share: number, at: (it: WorkItem) => string | null) => {
    const age = (r: Row): number | null => daysSince(at(r.item), asOf);
    return col(id, share, age, (r) => days(age(r)), { desc: true });
  };
  const inState = (share: number) => since('inState', share, (it) => it.state_changed);
  const dayCount = (id: 'lateBy' | 'unchanged', share: number) =>
    col(id, share, amount, (r) => late(plural(amount(r), 'day')), { desc: true });
  const parent = (share: number) => {
    const title = (r: Row): string | null => (r.item.parent === null ? null : (byId.get(r.item.parent)?.title ?? null));
    return col(
      'parent',
      share,
      title,
      (r) => {
        const t = title(r);
        return t === null ? none() : wrapped(under(t));
      },
      { minor: title },
    );
  };

  switch (key) {
    case 'late':
      return [
        col(
          'due',
          3,
          (r) => r.late?.due ?? null,
          (r) => (
            <span className="att-two">
              <span>{shortDate(r.late?.due, asOf)}</span>
              <span className="att-line att-type">{r.late?.sprint ?? TARGET_DATE}</span>
            </span>
          ),
        ),
        dayCount('lateBy', 2),
        pointsLeft(2),
      ];
    case 'stale':
      return [dayCount('unchanged', 2), inState(2.2), sprint(2)];
    case 'noEstimate':
      return [below(2), sprint(2.2), priority(1.6)];
    case 'orphan':
      return [parent(2.6), sprint(2), priority(1.6)];
    case 'doneLate':
      return [
        sprint(2),
        col(
          'closed',
          2.2,
          (r) => r.item.closed,
          (r) => shortEventDay(r.item.closed, asOf),
        ),
        dayCount('lateBy', 1.8),
      ];
    case 'mismatch':
      return [col('disagree', 5, reason, reason), below(2)];
    case 'blockedNoReason':
      return [inState(2.4), parent(3.8)];
    case 'notStarted':
    case 'noOwner':
      return [sprint(2.4), priority(1.6), pointsLeft(2), parent(3)];
    case 'nearlyDone': {
      const share = (r: Row): Progress | null => progress(r.item, kids, facts);
      return [
        col(
          'done',
          1.6,
          (r) => {
            const p = share(r);
            return p && percent(p);
          },
          (r) => <Done progress={share(r)} />,
          { desc: true },
        ),
        {
          id: 'whatIsLeft',
          label: HEADS.whatIsLeft,
          share: 5,
          value: (r) => share(r)?.left.length ?? 0,
          parts: (r) => {
            const items = share(r)?.left ?? [];
            return {
              list: items.length > 0 ? items.map((it) => ({ text: leftText(it) })) : [{ text: NEARLY.nothingLeft }],
              warn: false,
            };
          },
        },
        since('unchanged', 1.9, (it) => it.changed),
      ];
    }
    case 'next':
      return [priority(1.8), pointsLeft(2.2), parent(2.2)];
    default:
      return [REASONS];
  }
}
