import { describe, expect, it, vi } from 'vitest';
import type { HistoryItem } from '../../api/generated/HistoryItem';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import type { Profile } from '../../api/generated/Profile';
import type { MapModel } from '../mapModel';
import {
  forecastFrom,
  forecastItem,
  forecastNow,
  forecastSentence,
  subtree,
  type Boundary,
  type Forecast,
  type ForecastPlan,
  type ItemScope,
} from './forecast';
import type { PaceInput } from './input';
import { FORECAST_AS_OF, FORECAST_COLUMNS, TEN_A_SPRINT } from '../../testing/forecast';

vi.stubEnv('TZ', 'UTC');

const columns = FORECAST_COLUMNS;
const asOf = FORECAST_AS_OF;
const profile = {
  levels: [
    { name: 'Epics', types: ['Epic'] },
    { name: 'Stories', types: ['Story'] },
  ],
} as unknown as Profile;
const input = {
  model: { columns, groups: [], cardLevel: 1 } as unknown as MapModel,
  profile,
  asOf,
  sprint: 2,
  usePoints: true,
  visible: () => true,
} as unknown as PaceInput;

const story = (id: number, parent: number, points: number | null, done = false): HistoryItem => ({
  id,
  title: `Story ${id}`,
  item_type: 'Story',
  state: done ? 'Closed' : 'Active',
  state_category: done ? 'completed' : 'in_progress',
  points,
  iteration: '',
  parent,
  blocked_flag: false,
});
const group = (id: number, type: string, parent: number | null): HistoryItem => ({
  ...story(id, 0, null),
  item_type: type,
  parent,
});

/** Epic 1 > Feature 2 > stories 3 (open), 4 (done), 5; story 6 without points; epic 9 > story 10 (100 pts). */
const tree = (open5: number): HistoryItem[] => [
  group(1, 'Epic', null),
  group(2, 'Feature', 1),
  story(3, 2, 5),
  story(4, 2, 8, true),
  story(5, 2, open5),
  story(6, 1, null),
  group(9, 'Epic', null),
  story(10, 9, 100),
];
const plan: ForecastPlan = TEN_A_SPRINT;
const result = (before: HistoryItem[], now: HistoryItem[]): HistoryResult => ({
  snapshots: [before, now].map((items, i) => ({
    instant: plan.boundaries[i]?.instant ?? '',
    past: true,
    items,
    predecessors: [],
    dependencies: [],
  })),
  future: [],
  warnings: [],
});
const epic: ItemScope = { id: 1, label: 'Epic #1 Onboarding', state: 'Active', category: 'in_progress' };
const ok = (d: Forecast | { note: string }): Forecast => {
  if ('note' in d) throw new Error(d.note);
  return d;
};

describe('subtree', () => {
  it('collects the item and everything below it, and survives a cycle', () => {
    expect([...subtree(tree(20), 1)].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
    const loop = [group(1, 'Epic', 2), group(2, 'Feature', 1)];
    expect([...subtree(loop, 1)].sort()).toEqual([1, 2]);
  });
});

describe('forecastItem', () => {
  it('counts the open cards with points below the item, at every depth', () => {
    const d = ok(forecastItem(input, plan, result(tree(20), tree(20)), epic));
    // 5 + 20 open; the done story, epic 9's 100 and the story without points are left out.
    expect(d.points.map((p) => p.remaining)).toEqual([25, 25]);
    expect(forecastNow(d).left).toBe(25);
  });

  it('forecasts with the same simulation: 25 pts at 10 a sprint is done after 3 sprints', () => {
    const d = ok(forecastItem(input, plan, result(tree(20), tree(20)), epic));
    expect([d.sim?.done50, d.sim?.done85, d.sim?.runs]).toEqual([3, 3, 2000]);
    expect(d.future[2]?.name).toBe('Sprint 5');
    expect(forecastSentence(d)).toMatch(/^Epic #1 Onboarding: 25 pts left\. .*50% likely done by Sprint 5 /);
    expect(d.notes[0]).toMatch(/whole velocity/);
  });

  it('follows the structure as it was at each boundary', () => {
    // Story 5 was under epic 9 before, and moved under the feature since.
    const before = tree(20).map((it) => (it.id === 5 ? { ...it, parent: 9 } : it));
    const d = ok(forecastItem(input, plan, result(before, tree(20)), epic));
    expect(d.points.map((p) => p.remaining)).toEqual([5, 25]);
  });

  it('notes that little is left when it is done within the first sprint', () => {
    const d = ok(forecastItem(input, plan, result(tree(4), tree(4)), epic));
    expect(d.sim?.done85).toBe(1);
    expect(d.notes.at(-1)).toMatch(/Little is left: it is likely done within Sprint 3/);
  });

  it('makes no forecast for an item that is done, and says so', () => {
    const done = { ...epic, state: 'Closed', category: 'completed' as const };
    const d = ok(forecastItem(input, plan, result(tree(20), tree(20)), done));
    expect(d.sim).toBeNull();
    expect(d.notes.at(-1)).toMatch(/already done \(Closed\)\. 25 pts under it are still open/);
    expect(forecastSentence(d)).toBe('Epic #1 Onboarding: already done, with 25 pts still open under it.');
  });

  it('says there is nothing left when every card below it is done', () => {
    const allDone = tree(20).map((it) =>
      it.item_type === 'Story' ? story(it.id, it.parent ?? 0, it.points, true) : it,
    );
    const d = ok(forecastItem(input, plan, result(tree(20), allDone), epic));
    expect(d.sim).toBeNull();
    expect(forecastSentence(d)).toBe('Epic #1 Onboarding: nothing left, every story point under it is done.');
  });

  it('answers a note when no card below it has points, or it has no children', () => {
    const none = tree(20).map((it) => (it.parent === 2 ? { ...it, points: null } : it));
    expect(forecastItem(input, plan, result(none, none), epic)).toEqual({
      note: 'No story points under Epic #1 Onboarding: nothing to forecast. Estimate its cards first.',
    });
    const lone = { ...epic, id: 77, label: 'Epic #77 Empty' };
    expect('note' in forecastItem(input, plan, result(tree(20), tree(20)), lone)).toBe(true);
  });
});

describe('forecastFrom', () => {
  const boundary = (label: string, iso: string): Boundary => ({
    label,
    at: Date.parse(iso),
    instant: iso,
    sprint: null,
  });
  const plan: ForecastPlan = {
    boundaries: [
      boundary('Start of Sprint 1', '2026-11-02T00:00:00Z'),
      boundary('Start of Sprint 2', '2026-11-16T00:00:00Z'),
      boundary('Now', '2026-12-20T09:00:00Z'),
    ],
    sample: [],
  };
  const input = {
    model: { columns: [], groups: [], groupLevel: 0, cardLevel: 0 } as unknown as MapModel,
    profile: { blocked_states: [], levels: [{ name: 'Stories', types: ['Story'] }], fields: { points: 'Points' } },
    links: { preds: new Map(), succs: new Map() },
    asOf: '2026-12-20T09:00:00Z',
    calendar: { working_days: [], days_off: [] },
    sprint: 0,
    usePoints: true,
    visible: () => true,
  } as unknown as PaceInput;
  const story = {
    id: 1,
    title: 't',
    item_type: 'Story',
    state: 'New',
    state_category: 'proposed' as const,
    points: 5,
    iteration: 'P',
    parent: null,
    blocked_flag: false,
  };
  /** `counts[n]` stories at boundary n. */
  const answer = (counts: number[]): HistoryResult => ({
    snapshots: plan.boundaries.map((b, n) => ({
      instant: b.instant,
      past: b.label !== 'Now',
      items: Array.from({ length: counts[n] ?? 0 }, (_, k) => ({ ...story, id: k + 1 })),
      predecessors: [],
      dependencies: [],
    })),
    future: [],
    warnings: [],
  });

  it('says history is missing instead of a rise from 0 when only now holds items', () => {
    expect(forecastFrom(input, plan, answer([0, 0, 3]))).toEqual({
      note: 'No history before 20 Dec: the forecast needs past sprints.',
    });
  });

  it('draws as before once a past boundary holds items', () => {
    const d = forecastFrom(input, plan, answer([0, 2, 3]));
    expect('note' in d ? d.note : 'drawn').toBe('drawn');
    expect(forecastFrom(input, plan, answer([0, 0, 0]))).toEqual({ note: 'No story points in the backlog history.' });
  });
});
