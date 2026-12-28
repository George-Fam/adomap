import type { SprintPace } from '../../domain/overview/pace';
import { USUAL_LABEL, usualDetail } from '../../domain/pace/usual';
import { formatNumber, formatTotal, isShortened } from '../../domain/pace/stats';
import { DEFAULT_STALE_DAYS } from '../attention/model';
import type { ViewContext } from '../contract';
import { plural } from '../shared/format';
import { overviewSignals, type Inputs, type Signal } from './model';

export interface StatusRow {
  key: 'pace' | 'held' | 'late' | 'stale' | 'done';
  name: string;
  main: string;
  line: string;
  more?: string;
  // The full numbers when `line` has shortened ones.
  exact?: string;
}

export const UNKNOWN = 'Unknown';
export const CRITICAL_LATE = 'Critical path is late';
export const PACE_NAME = 'Sprint pace';

export function paceRow(pace: SprintPace): StatusRow {
  const row = { key: 'pace' as const, name: PACE_NAME };
  if (pace.kind === 'none')
    return { ...row, main: UNKNOWN, line: pace.sprint ? `${pace.sprint}: ${pace.note}` : pace.note };
  const more = pace.level ? `${pace.sprint}, counting ${pace.level}` : pace.sprint;
  return { ...row, main: USUAL_LABEL[pace.status.pace], line: usualDetail(pace.status, pace.unit, pace.sprints), more };
}

type CountText = Pick<StatusRow, 'key' | 'name' | 'line'> & { more?: string | undefined; none: string };

function countRow(sig: Signal, { key, name, line, more, none }: CountText): StatusRow {
  if (sig.off !== null) return { key, name, main: UNKNOWN, line: sig.off };
  const row = { key, name, ...(more ? { more } : {}) };
  return sig.count === 0 ? { ...row, main: 'None', line: none } : { ...row, main: plural(sig.count, 'item'), line };
}

// The page and the report both draw these rows, so they always say the same.
export function statusRows(ctx: Inputs & Pick<ViewContext, 'model' | 'profile'>): StatusRow[] {
  const { heldUp, late, stale, done } = overviewSignals(ctx);
  const worst = ({ worst: w }: Signal): string => (w ? `Worst: #${w.item.id}, ${w.detail}` : '');
  const level = ctx.profile.levels[ctx.model.cardLevel]?.name ?? 'cards';
  const points = ctx.profile.fields.points !== null && done.points > 0;
  const days = plural(DEFAULT_STALE_DAYS, 'day');
  const doneRow = { key: 'done' as const, name: 'Done so far' };
  return [
    countRow(heldUp, {
      key: 'held',
      name: 'Held up',
      line: worst(heldUp),
      none: 'Nothing blocked or waiting on an external dependency',
    }),
    countRow(late, {
      key: 'late',
      name: 'Late',
      line: worst(late),
      more:
        late.undated > 0 ? `${plural(late.undated, 'open item has', 'open items have')} no date to check` : undefined,
      none: 'Nothing late among open items with a date',
    }),
    countRow(stale, {
      key: 'stale',
      name: 'Stale',
      line: `No change for ${days} or more`,
      more: worst(stale),
      none: `Nothing in progress has gone ${days} without a change`,
    }),
    done.count === 0
      ? { ...doneRow, main: 'None', line: `No ${level} to count` }
      : {
          ...doneRow,
          main: `${Math.round((100 * done.done) / done.count)}%`,
          line: `${done.done} of ${done.count} ${level} done`,
          ...(points && {
            more: `${formatTotal(done.donePoints)} of ${formatTotal(done.points)} points${done.level ? ` (${done.level})` : ''}`,
          }),
          ...(points &&
            isShortened(done.points) && {
              exact: `${formatNumber(done.donePoints)} of ${formatNumber(done.points)} points`,
            }),
        },
  ];
}
