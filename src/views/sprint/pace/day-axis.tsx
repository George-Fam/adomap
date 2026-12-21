import { Switch, Tooltip } from '@fluentui/react-components';
import type { ScaleLinear } from 'd3-scale';
import { useCallback, useEffect, useReducer } from 'react';
import type { TeamCalendar } from '../../../api/generated/TeamCalendar';
import type { BurndownPoint } from '../../../domain/pace/burndown';
import { AxisBottom } from '../../shared/chart/axes';
import { dayMonth } from '../../shared/format';
import type { PaceContext } from './types';

/**
 * The time axis of the day-based charts: marks on the day boundaries (where the points are), each
 * day's date in the middle of its column. Dates are thinned to fit `step` px per day.
 */
export function DayAxis(props: {
  x: ScaleLinear<number, number>;
  full: number;
  points: readonly Pick<BurndownPoint, 'x' | 'day'>[];
  step: number;
}) {
  const { x, full, points } = props;
  const every = Math.max(1, Math.ceil(46 / Math.max(1, props.step)));
  return (
    <>
      <AxisBottom scale={x} height={full} tickValues={points.map((p) => p.x)} format={() => ''} />
      {points.map((p) =>
        !p.day || (p.x - 1) % every !== 0 ? null : (
          <text key={p.x} className="chart-tick" x={x(p.x - 0.5)} y={full + 18} textAnchor="middle">
            {dayMonth(p.day)}
          </text>
        ),
      )}
    </>
  );
}

/** A way to redraw the calling component. */
export function useRedraw(): () => void {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  return useCallback(() => bump(), []);
}

/**
 * The "Working days only" choice of the day-based charts (burndown, cumulative flow): the image's
 * from `headless`, else the view's, followed as it changes (the charts showing it share it).
 */
export function useWorkingOnly(ctx: PaceContext): boolean {
  const redraw = useRedraw();
  const prefs = ctx.prefs;
  useEffect(() => prefs?.onWorkingOnlyChange(redraw), [prefs, redraw]);
  return ctx.headless?.workingOnly ?? prefs?.workingOnly ?? false;
}

/** The chart header's day controls: the switch when it changes something, a note without a team calendar. */
export function DaysControls(props: {
  ctx: PaceContext;
  calendar: TeamCalendar | null;
  switchable: boolean;
  only: boolean;
}) {
  if (!props.calendar)
    return <span className="sprint-muted burndown-calendar">No team working days: every day counts</span>;
  if (!props.switchable) return null;
  return (
    <Tooltip
      relationship="description"
      content={props.only ? 'Show every day of the sprint' : 'Take the non-working days out of the axis'}
    >
      <Switch
        size="small"
        className="burndown-days"
        label="Working days only"
        checked={props.only}
        onChange={(e) => props.ctx.prefs?.toggleWorkingOnly(e.currentTarget)}
      />
    </Tooltip>
  );
}
