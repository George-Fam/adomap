import { describe, expect, it } from 'vitest';
import type { HistoryItem } from '../../api/generated/HistoryItem';
import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { MapModel } from '../mapModel';
import { childrenIndex } from '../workspace';
import { forecastItem, type ForecastPlan, type ItemScope } from './forecast';
import { forecastHint, forecastInput, isForecastable, itemScope } from './itemForecast';
import { FORECAST_AS_OF, FORECAST_COLUMNS, TEN_A_SPRINT } from '../../testing/forecast';

const columns = FORECAST_COLUMNS;
const asOf = FORECAST_AS_OF;
const profile = {
  levels: [
    { name: 'Epics', types: ['Epic'] },
    { name: 'Features', types: ['Feature'] },
    { name: 'Stories', types: ['Story'] },
  ],
  fields: { points: 'Points' },
} as unknown as Profile;
const base = {
  model: { columns, groups: [], cardLevel: 2 } as unknown as MapModel,
  profile,
  links: { before: new Map(), after: new Map(), open: { before: new Map(), after: new Map() } },
  asOf,
  calendar: null,
  byId: new Map<number, WorkItem>(),
};
const wi = (id: number, type: string, parent: number | null): WorkItem =>
  ({ id, title: `T${id}`, item_type: type, state: 'Active', state_category: 'in_progress', parent }) as WorkItem;
const items = [wi(1, 'Epic', null), wi(2, 'Feature', 1), wi(3, 'Story', 2), wi(4, 'Epic', null), wi(5, 'Feature', 4)];
const kids = childrenIndex(items);
const at = (id: number): WorkItem => items.find((i) => i.id === id) as WorkItem;

describe('isForecastable', () => {
  it('accepts a non-card item with card-level descendants, at any depth', () => {
    expect(isForecastable(at(1), base, kids)).toBe(true);
    expect(isForecastable(at(2), base, kids)).toBe(true);
  });
  it('refuses a card, and an item with no card below it', () => {
    expect(isForecastable(at(3), base, kids)).toBe(false);
    expect(isForecastable(at(4), base, kids)).toBe(false);
  });
  it('follows the card level: with Features as cards, an Epic qualifies and a Feature does not', () => {
    const features = { ...base, model: { ...base.model, cardLevel: 1 } as MapModel };
    expect(isForecastable(at(4), features, kids)).toBe(true);
    expect(isForecastable(at(2), features, kids)).toBe(false);
  });
});

describe('itemScope and forecastInput', () => {
  it('names the item by type, id and title', () => {
    expect(itemScope(at(1))).toEqual({ id: 1, label: 'Epic #1 T1', state: 'Active', category: 'in_progress' });
  });
  it('uses the sprint running at asOf, no filters, points when the profile has them', () => {
    const input = forecastInput({ ...base, asOf: '2026-01-20T12:00:00Z' });
    expect([input.sprint, input.usePoints, input.visible(99)]).toEqual([1, true, true]);
    const none = { ...profile, fields: { points: null } } as unknown as Profile;
    expect(forecastInput({ ...base, profile: none }).usePoints).toBe(false);
  });
});

describe('forecastHint', () => {
  const story = (id: number, points: number, done = false): HistoryItem =>
    ({
      id,
      title: `S${id}`,
      item_type: 'Story',
      state: done ? 'Closed' : 'Active',
      state_category: done ? 'completed' : 'in_progress',
      points,
      iteration: '',
      parent: 1,
    }) as HistoryItem;
  const epic: ItemScope = { id: 1, label: 'Epic #1 T1', state: 'Active', category: 'in_progress' };
  const plan: ForecastPlan = TEN_A_SPRINT;
  const run = (now: HistoryItem[], scope = epic): ReturnType<typeof forecastHint> => {
    const snapshots = [now, now].map((it, i) => ({
      instant: plan.boundaries[i]?.instant ?? '',
      past: true,
      items: [{ ...story(1, 0), item_type: 'Epic', parent: null, points: null }, ...it],
      predecessors: [],
      dependencies: [],
    }));
    const d = forecastItem(forecastInput(base), plan, { snapshots, future: [], warnings: [] }, scope);
    if ('note' in d) throw new Error(d.note);
    return forecastHint(d);
  };
  it('names the sprint the median run finishes in', () => {
    const hint = run([story(2, 25)]);
    expect(hint.text).toBe('≈ Sprint 5 (50%, pace simulation)');
    expect(hint.title).toMatch(/^Epic #1 T1: 25 pts left\./);
  });
  it('says done when nothing is left or the item is done', () => {
    expect(run([story(2, 25, true)]).text).toBe('done');
    expect(run([story(2, 25)], { ...epic, state: 'Closed', category: 'completed' }).text).toBe('done');
  });
});
