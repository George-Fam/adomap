import { describe, expect, it } from 'vitest';
import type { Iteration } from '../../api/generated/Iteration';
import type { KeptItem } from '../../api/generated/KeptItem';
import type { Profile } from '../../api/generated/Profile';
import { prng } from '../pace/monteCarlo';
import { workItem } from '../../testing/workItem';
import { changesBetween, comparable, keptItems, type Change, type Kept } from './changes';

const profile = {
  levels: [{ name: 'Stories', types: ['Story'] }],
  types: [{ name: 'Story', states: [{ name: 'New', category: 'proposed' }] }],
  hidden_types: [],
  hidden_states: ['Idea', 'Archived'],
  blocked_states: ['Blocked'],
  dependency_types: [],
  fields: { points: 'p', blocked_flag: null },
} as unknown as Profile;

const item = (id: number, over: Partial<KeptItem> = {}): KeptItem => ({
  id,
  item_type: 'Story',
  state: 'New',
  state_category: 'proposed',
  points: 3,
  iteration: 'P\\S1',
  blocked: false,
  ...over,
});
const sprint = (path: string, start = '2026-01-05', finish = '2026-01-16'): Iteration => ({
  path,
  name: path.split('\\').pop() ?? '',
  start,
  finish,
});
const kept = (items: KeptItem[], sprints: Iteration[] = []): Kept => ({ items, sprints });
const kinds = (before: Partial<KeptItem>, now: Partial<KeptItem>): string[] =>
  changesBetween(kept([item(1, before)]), kept([item(1, now)])).map((c) => c.kind);

const CLOSED = { state: 'Closed', state_category: 'completed' } as const;
const REMOVED = { state: 'Removed', state_category: 'removed' } as const;
const ACTIVE = { state: 'Active', state_category: 'in_progress' } as const;

describe('changes since the last reading', () => {
  it('names each kind of change', () => {
    expect(kinds({}, {})).toEqual([]);
    expect(kinds({}, CLOSED)).toEqual(['finished']);
    expect(kinds({}, REMOVED)).toEqual(['removed']);
    expect(kinds(CLOSED, ACTIVE)).toEqual(['reopened']);
    expect(kinds(REMOVED, {})).toEqual(['reopened']);
    expect(kinds({}, ACTIVE)).toEqual(['state']);
    expect(kinds({}, { iteration: 'P\\S2' })).toEqual(['moved']);
    expect(kinds({ points: null }, { points: 5 })).toEqual(['estimate']);
    expect(kinds({}, { blocked: true })).toEqual(['blocked']);
    expect(kinds({ blocked: true }, {})).toEqual(['unblocked']);
    expect(kinds({}, { item_type: 'Bug' })).toEqual(['type']);
    expect(changesBetween(kept([item(1)]), kept([item(2)])).map((c) => [c.kind, c.id])).toEqual([
      ['new', 2],
      ['gone', 1],
    ]);
  });

  it('gives an item one change per thing that changed', () => {
    expect(kinds({}, { ...CLOSED, iteration: 'P\\S2', points: 5 })).toEqual(['finished', 'moved', 'estimate']);
  });

  it('keeps items of the chosen team only, and an item that ended in a hidden state', () => {
    const items = [
      workItem(1, { teams: ['A'] }),
      workItem(2, { teams: ['B'] }),
      workItem(3, { teams: ['A'], state: 'Idea' }),
      workItem(4, { teams: ['A'], state: 'Archived', state_category: 'completed' }),
    ];
    const list = keptItems(items, (it) => it.teams.includes('A'), profile);
    expect(list.map((it) => it.id)).toEqual([1, 4]);
    expect(Object.keys(list[0] ?? {}).sort()).toEqual(
      ['blocked', 'id', 'item_type', 'iteration', 'points', 'state', 'state_category'].sort(),
    );
  });

  it('follows a renamed sprint, and does not guess between two', () => {
    const run = (now: Iteration[], iteration: string): string[] =>
      changesBetween(kept([item(1)], [sprint('P\\S1')]), kept([item(1, { iteration })], now)).map((c) => c.kind);
    expect(run([sprint('P\\S1 hardening')], 'P\\S1 hardening')).toEqual([]);
    expect(run([sprint('Q\\S1')], 'Q\\S1')).toEqual([]);
    expect(run([sprint('P\\X'), sprint('P\\Y')], 'P\\X')).toEqual(['moved']);
    expect(run([sprint('P\\S1'), sprint('P\\S9')], 'P\\S9')).toEqual(['moved']);
  });

  it('follows a renamed sprint without dates only when one went and one came under the same parent', () => {
    const undated = (path: string): Iteration => ({ path, name: path, start: null, finish: null });
    const run = (before: string[], now: string[], to: string): string[] =>
      changesBetween(
        kept([item(1, { iteration: 'P\\Later' })], before.map(undated)),
        kept([item(1, { iteration: to })], now.map(undated)),
      ).map((c) => c.kind);
    expect(run(['P\\Later'], ['P\\Someday'], 'P\\Someday')).toEqual([]);
    expect(run(['P\\Later'], ['P\\A', 'P\\B'], 'P\\A')).toEqual(['moved']);
    expect(run(['P\\Later', 'P\\Ideas'], ['P\\A'], 'P\\A')).toEqual(['moved']);
    expect(run(['P\\Later'], ['Q\\Later'], 'Q\\Later')).toEqual(['moved']);
  });

  it('is comparable only under the same rules for items and states', () => {
    const none = { wiql_filter: '' };
    expect(comparable({ ...profile, name: 'Other', id: 'x' }, none)).toBe(comparable(profile, none));
    expect(comparable({ ...profile, hidden_states: [] }, none)).not.toBe(comparable(profile, none));
    expect(comparable(profile, { wiql_filter: 'x' })).not.toBe(comparable(profile, none));
  });
});

function applied(items: readonly KeptItem[], changes: readonly Change[]): KeptItem[] {
  const out = new Map(items.map((it) => [it.id, { ...it }]));
  for (const c of changes) {
    if (c.kind === 'new') out.set(c.id, c.item);
    if (c.kind === 'gone') out.delete(c.id);
    const it = out.get(c.id);
    if (!it) continue;
    if ('to' in c && typeof c.to === 'object' && c.to !== null) Object.assign(it, c.to);
    if (c.kind === 'moved') it.iteration = c.to;
    if (c.kind === 'estimate') it.points = c.to;
    if (c.kind === 'blocked' || c.kind === 'unblocked') it.blocked = c.kind === 'blocked';
    if (c.kind === 'type') it.item_type = c.to;
  }
  return [...out.values()].sort((a, b) => a.id - b.id);
}

describe('on random data', () => {
  it('gives the new state when the changes are applied to the old one', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const rand = prng(seed);
      const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)] as T;
      const some = (): KeptItem[] =>
        Array.from({ length: 25 }, (_, i) => i + 1)
          .filter(() => rand() < 0.8)
          .map((id) =>
            item(id, {
              ...pick([{}, {}, ACTIVE, CLOSED, REMOVED, { state: 'Doing', state_category: 'in_progress' as const }]),
              points: pick([null, 0, 3, 5]),
              iteration: pick(['P', 'P\\S1', 'P\\S2']),
              blocked: rand() < 0.2,
              item_type: pick(['Story', 'Story', 'Bug']),
            }),
          );
      const [before, now] = [some(), some()];
      const changes = changesBetween(kept(before), kept(now));
      expect(applied(before, changes)).toEqual(now);
      expect(changesBetween(kept(now), kept(now))).toEqual([]);
      for (const c of changes) {
        const was = before.find((it) => it.id === c.id);
        const is = now.find((it) => it.id === c.id);
        if (c.kind === 'moved') expect([c.from, c.to]).toEqual([was?.iteration, is?.iteration]);
        if (c.kind === 'estimate') expect([c.from, c.to]).toEqual([was?.points, is?.points]);
        if (c.kind === 'finished')
          expect([was?.state_category === 'completed', is?.state_category]).toEqual([false, 'completed']);
      }
    }
  });
});
