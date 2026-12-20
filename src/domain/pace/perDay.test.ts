import { describe, expect, it, vi } from 'vitest';
import type { HistoryItem } from '../../api/generated/HistoryItem';
import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import type { Profile } from '../../api/generated/Profile';
import { burndownDays, burndownSeries } from './burndown';
import { busiestDay, perDayFlow } from './perDay';

// Fixtures are UTC instants; the zone rules are tested in src/domain/sprints.test.ts.
vi.stubEnv('TZ', 'UTC');

const profile = { blocked_states: [] } as unknown as Profile;
const DAY = 86_400_000;
// Thursday 1 Jan 2026 to Tuesday 6 Jan: Thu, Fri, Sat, Sun, Mon, Tue.
const first = Date.parse('2026-01-01T00:00:00Z');
const bounds = Array.from({ length: 7 }, (_, k) => new Date(first + k * DAY));
const canonical = (t: Date): string => `${t.toISOString().slice(0, 19)}Z`;
const story = (id: number, points: number, done: boolean): HistoryItem => ({
  id,
  title: `Story ${id}`,
  item_type: 'Story',
  state: done ? 'Closed' : 'New',
  state_category: done ? 'completed' : 'proposed',
  points,
  iteration: 'P\\Sprint 1',
  parent: null,
  blocked_flag: false,
});
/** The sprint at the end of day `k` (0: its start): story 1 (3 pts) done on Fri, 2 (5 pts) added Sat and done Mon, 3 (8 pts) added Tue. */
function at(k: number): HistoryItem[] {
  const out = [story(1, 3, k >= 2), story(4, 2, false)];
  if (k >= 3) out.push(story(2, 5, k >= 5));
  if (k >= 6) out.push(story(3, 8, false));
  return out;
}
const snap = (instant: string, k: number): HistorySnapshot => ({
  instant,
  past: true,
  items: at(k),
  predecessors: [],
  dependencies: [],
});
const calendar = { working_days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], days_off: [] } as never;

describe('perDayFlow', () => {
  // As of Tuesday noon: Tuesday is so far, as of now.
  const nowMs = first + 5.5 * DAY;
  const nowInstant = canonical(new Date(nowMs));
  const snaps = [...bounds.slice(0, 6).map((b, k) => snap(canonical(b), k)), snap(nowInstant, 6)];
  const plan = { bounds, nowMs, nowInstant };

  it('gives the points completed and added each day, the day not over as of now', () => {
    const days = burndownDays(calendar, bounds, false);
    const flow = perDayFlow(burndownSeries(plan, snaps, profile, () => true, days));
    expect(flow.map((d) => [d.x, d.completed, d.added, d.off, d.sofar])).toEqual([
      [1, 0, 0, false, false],
      [2, 3, 0, false, false],
      [3, 0, 5, true, false],
      [4, 0, 0, true, false],
      [5, 5, 0, false, false],
      [6, 0, 8, false, true],
    ]);
    expect(busiestDay(flow)?.x).toBe(5);
  });

  it('counts a non-working day with the working day before it, working days only', () => {
    const days = burndownDays(calendar, bounds, true);
    const flow = perDayFlow(burndownSeries(plan, snaps, profile, () => true, days));
    expect(flow.map((d) => [d.x, d.completed, d.added, d.folded, d.sofar])).toEqual([
      [1, 0, 0, 0, false],
      [2, 3, 5, 2, false],
      [3, 5, 0, 0, false],
      [4, 0, 8, 0, true],
    ]);
  });

  it('has no numbers for a day not reached, and no busiest day without completions', () => {
    const early = { bounds, nowMs: first + 0.5 * DAY, nowInstant: canonical(new Date(first + 0.5 * DAY)) };
    const flow = perDayFlow(
      burndownSeries(early, [snap(canonical(new Date(first)), 0)], profile, () => true, {
        working: burndownDays(null, bounds, false).working,
        only: false,
      }),
    );
    expect(flow.map((d) => d.completed)).toEqual([null, null, null, null, null, null]);
    expect(busiestDay(flow)).toBeNull();
  });
});
