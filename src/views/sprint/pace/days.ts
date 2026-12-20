import type { TeamCalendar } from '../../../api/generated/TeamCalendar';
import { h } from '../../shared/dom';

/**
 * The "Working days only" choice of the day-based charts (burndown, cumulative flow): one value for
 * the session, like the Pace panel's open state, and the charts showing it follow a change.
 */
let workingOnly = false;
const listeners = new Set<(source: Element | null) => void>();

export function workingOnlyChoice(): boolean {
  return workingOnly;
}

/** Sets the choice and tells the charts; `source` is the button that was pressed (it keeps the focus). */
function choose(value: boolean, source: Element | null): void {
  workingOnly = value;
  for (const l of [...listeners]) l(source);
}

/** Calls `listener` when the choice changes; returns the way to stop. */
export function onWorkingOnlyChange(listener: (source: Element | null) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * The chart header's day controls: the switch when it changes something (some days are working days,
 * some are not), a note without a team calendar, nothing otherwise.
 */
export function daysControls(calendar: TeamCalendar | null, switchable: boolean, only: boolean): HTMLElement[] {
  if (!calendar) {
    return [h('span', { class: 'sprint-muted burndown-calendar' }, 'No team working days: every day counts')];
  }
  if (!switchable) return [];
  const toggle = h(
    'button',
    {
      type: 'button',
      class: 'chart-toggle burndown-days',
      'aria-pressed': String(only),
      title: only ? 'Show every day of the sprint' : 'Take the non-working days out of the axis',
    },
    'Working days only',
  );
  toggle.addEventListener('click', () => choose(!workingOnly, toggle));
  return [toggle];
}
