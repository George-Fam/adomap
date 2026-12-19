import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TeamCalendar } from '../api/generated/TeamCalendar';
import { idealShares, isWorkingDay, workingAxis, workingDaysBetween, workingFlags } from './calendar';

afterEach(() => vi.unstubAllEnvs());

// Monday to Friday, with Friday 17 April 2026 off.
const CAL: TeamCalendar = {
  working_days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
  days_off: [{ start: '2026-04-17', end: '2026-04-17' }],
};
/** Local midnights from Monday 13 April 2026, `n + 1` of them. */
const bounds = (n: number): Date[] => Array.from({ length: n + 1 }, (_, k) => new Date(2026, 3, 13 + k));

describe('working days', () => {
  it.each(['America/Los_Angeles', 'Asia/Tokyo'])('reads local dates in %s', (tz) => {
    vi.stubEnv('TZ', tz);
    expect(workingFlags(CAL, bounds(14))).toEqual([
      ...[true, true, true, true, false, false, false],
      ...[true, true, true, true, true, false, false],
    ]);
    // From Wednesday noon to the midnight after Friday 24: Wed, Thu, then Mon to Fri.
    const from = new Date(2026, 3, 15, 12).getTime();
    expect(workingDaysBetween(CAL, from, new Date(2026, 3, 25).getTime())).toBe(7);
  });

  it('counts working days from an activated to a closed time: none within a day or across a weekend', () => {
    const at = (d: number, hour: number): number => new Date(2026, 3, d, hour).getTime();
    expect(workingDaysBetween(CAL, at(14, 9), at(14, 17))).toBe(0);
    // Thursday 16 noon to Monday 20 noon: Thu and Mon (Friday 17 is off, the weekend is not worked).
    expect(workingDaysBetween(CAL, at(16, 12), at(20, 12))).toBe(1);
    expect(workingDaysBetween(CAL, at(14, 9), at(16, 9))).toBe(2);
    expect(workingDaysBetween(null, at(16, 12), at(20, 12))).toBe(4);
  });

  it('counts every day without a calendar, and day off ranges include both ends', () => {
    expect(workingFlags(null, bounds(7)).every(Boolean)).toBe(true);
    const range = { ...CAL, days_off: [{ start: '2026-04-14', end: '2026-04-16' }] };
    expect([13, 14, 16, 17].map((d) => isWorkingDay(range, new Date(2026, 3, d)))).toEqual([true, false, false, true]);
  });
});

describe('burndown axes', () => {
  // Mon, Tue, Wed off, Thu, Fri, Sat, Sun, Mon.
  const week = [true, true, false, true, true, false, false, true];

  it('the ideal line goes down over working days only', () => {
    expect(idealShares(week).map((v) => v * 5)).toEqual([5, 4, 3, 3, 2, 1, 1, 1, 0].map((v) => expect.closeTo(v, 9)));
    expect(idealShares([false, false])).toEqual([1, 0.5, 0]);
  });

  it('working days only: each working day ends where the next one starts', () => {
    expect(workingAxis(week)).toEqual({
      start: 0,
      ends: [
        { day: 0, boundary: 1 },
        { day: 1, boundary: 3 },
        { day: 3, boundary: 4 },
        { day: 4, boundary: 7 },
        { day: 7, boundary: 8 },
      ],
    });
    // Days off at the start move the first point; at the end they fold into the last one.
    expect(workingAxis([false, true, false])).toEqual({ start: 1, ends: [{ day: 1, boundary: 3 }] });
    expect(workingAxis([false, false])).toBeNull();
  });
});
