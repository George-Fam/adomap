import { describe, expect, it, vi } from 'vitest';
import type { HistoryItem } from '../../api/generated/HistoryItem';
import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import type { Profile } from '../../api/generated/Profile';
import { burndownDays, burndownSeries } from './burndown';
import { scopeChanged, scopeChangeText, scopeSentence, scopeSeries, scopeSums } from './scope';

// Fixtures are UTC instants; the zone rules are tested in src/domain/sprints.test.ts.
vi.stubEnv('TZ', 'UTC');

const profile = { blocked_states: [] } as unknown as Profile;
const DAY = 86_400_000;
// Thursday 1 Jan 2026 to Tuesday 6 Jan: Thu, Fri, Sat, Sun, Mon, Tue.
const first = Date.parse('2026-01-01T00:00:00Z');
const bounds = Array.from({ length: 7 }, (_, k) => new Date(first + k * DAY));
const canonical = (t: Date): string => `${t.toISOString().slice(0, 19)}Z`;
const story = (id: number, points: number | null, category: 'proposed' | 'completed' | 'removed'): HistoryItem => ({
  id,
  title: `Story ${id}`,
  item_type: 'Story',
  state: category,
  state_category: category,
  points,
  iteration: 'P\\Sprint 1',
  parent: null,
  blocked_flag: false,
});
/**
 * The sprint at the end of day `k` (0: its start). Story 1 (3 pts) done on Fri; 2 (5 pts) added Sat;
 * 3 (8 pts) re-estimated to 5 on Mon; 4 (2 pts) moved out on Mon; 5 (1 pt) removed on Tue; 6 added
 * without points on Fri, estimated 2 on Tue.
 */
function at(k: number): HistoryItem[] {
  const out = [story(1, 3, k >= 2 ? 'completed' : 'proposed'), story(3, k >= 5 ? 5 : 8, 'proposed')];
  if (k < 5) out.push(story(4, 2, 'proposed'));
  out.push(story(5, 1, k >= 6 ? 'removed' : 'proposed'));
  if (k >= 2) out.push(story(6, k >= 6 ? 2 : null, 'proposed'));
  if (k >= 3) out.push(story(2, 5, 'proposed'));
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
// As of Tuesday noon: Tuesday is so far, as of now.
const nowMs = first + 5.5 * DAY;
const nowInstant = canonical(new Date(nowMs));
const snaps = [...bounds.slice(0, 6).map((b, k) => snap(canonical(b), k)), snap(nowInstant, 6)];
const plan = { bounds, nowMs, nowInstant };
const scope = (only: boolean) => {
  const points = burndownSeries(plan, snaps, profile, () => true, burndownDays(calendar, bounds, only));
  return scopeSeries(plan, snaps, () => true, points);
};

describe('scopeSeries', () => {
  it('gives the total each day and keeps added, removed and re-estimated apart', () => {
    const s = scope(false);
    expect(s.map((p) => p.total)).toEqual([14, 14, 14, 19, 19, 14, 15]);
    expect(s.map((p) => [p.x, scopeSums(p), scopeChanged(p)])).toEqual([
      [0, { added: 0, removed: 0, reestimated: 0 }, false],
      [1, { added: 0, removed: 0, reestimated: 0 }, false],
      // Story 6 joined without points: no scope change.
      [2, { added: 0, removed: 0, reestimated: 0 }, false],
      [3, { added: 5, removed: 0, reestimated: 0 }, true],
      [4, { added: 0, removed: 0, reestimated: 0 }, false],
      [5, { added: 0, removed: 2, reestimated: -3 }, true],
      [6, { added: 0, removed: 1, reestimated: 2 }, true],
    ]);
    expect(s[5]?.removed).toEqual([{ id: 4, title: 'Story 4', points: 2, why: 'moved' }]);
    expect(s[5]?.reestimated).toEqual([{ id: 3, title: 'Story 3', points: -3 }]);
    expect(s[6]?.removed).toEqual([{ id: 5, title: 'Story 5', points: 1, why: 'removed' }]);
    // Each total is the one before plus what changed it.
    for (let k = 1; k < s.length; k++) {
      const p = s[k] as (typeof s)[number];
      const d = scopeSums(p);
      expect(p.total).toBe((s[k - 1]?.total ?? 0) + d.added - d.removed + d.reestimated);
    }
  });

  it('folds the non-working days into the working day before them with working days only', () => {
    const s = scope(true);
    // Start (Thu), Thu, Fri (with Sat and Sun), Mon, Tue so far.
    expect(s.map((p) => p.total)).toEqual([14, 14, 19, 14, 15]);
    expect(s.map((p) => scopeSums(p).added)).toEqual([0, 0, 5, 0, 0]);
  });

  it('leaves the points not reached empty', () => {
    const points = burndownSeries(plan, snaps.slice(0, 3), profile, () => true, burndownDays(calendar, bounds, false));
    const s = scopeSeries(plan, snaps.slice(0, 3), () => true, points);
    expect(s.map((p) => p.total)).toEqual([14, 14, 14, null, null, null, null]);
    expect(s.slice(3).every((p) => !scopeChanged(p))).toBe(true);
  });
});

describe('scopeSentence', () => {
  it('sums the changes and keeps re-estimates apart', () => {
    expect(scopeSentence(scope(false))).toBe(
      'Scope: 14 pts at the start, 15 at the last point (+5 added, −3 removed, re-estimated −1).',
    );
    expect(scopeChangeText({ added: 0, removed: 0, reestimated: 2 })).toBe('re-estimated +2');
    expect(scopeSentence(scope(false).slice(0, 2))).toBe(
      'Scope: 14 pts at the start, 14 at the last point (unchanged).',
    );
  });
});
