import { describe, expect, it, vi } from 'vitest';
import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { EMPTY_OVERLAY } from '../../domain/settings';
import { snapshot, sprints } from '../../testing/paceProject';
import { workItem } from '../../testing/workItem';
import { viewContext } from '../context';
import type { ViewContext } from '../contract';
import { FIRST_VISIT, newMark, NO_COPY, readingOf, sinceText, spokenText, type Reading } from './reading';

vi.stubEnv('TZ', 'UTC');

const profile = {
  levels: [
    { name: 'Features', types: ['Feature'] },
    { name: 'Stories', types: ['Story'] },
  ],
  types: [],
  hidden_types: [],
  hidden_states: [],
  blocked_states: ['Blocked'],
  dependency_types: [],
  fields: { points: 'p' },
} as unknown as Profile;

const NOW = new Date('2026-01-07T09:10:00Z');
const context = (items: WorkItem[], p = profile, team = false, at = NOW): ViewContext => {
  const s = snapshot(items, {
    iterations: [...sprints('S', 3), { path: 'P\\Backlog', name: 'Backlog', start: null, finish: null }],
    teams: team ? ['A', 'B'].map((t) => ({ project: 'P', team: t, iterations: [] })) : [],
  });
  return viewContext(s, p, at.getTime() / 1000, { groupLevel: 0, cardLevel: 1 }, !team);
};
const story = (id: number, over: Partial<WorkItem> = {}): WorkItem =>
  workItem(id, { iteration: 'P\\S2', points: 3, ...over });
const read = (before: ViewContext, now: ViewContext, overlay = EMPTY_OVERLAY): Reading =>
  readingOf(now, overlay, { canKeep: true, mark: newMark(before, EMPTY_OVERLAY, NOW) });
const lines = (before: WorkItem[], now: WorkItem[]): string[] => {
  const r = read(context(before), context(now));
  if (r.kind === 'message') return [r.text];
  return r.lines.map((l) => `${l.count} ${l.text}: ${l.items.map((i) => `#${i.id} ${i.detail}`.trim()).join(', ')}`);
};

describe('what changed, as read on the Overview', () => {
  it('says so when there is nothing to compare with, or no place for a copy', () => {
    const ctx = context([story(1)]);
    expect(readingOf(ctx, EMPTY_OVERLAY, { canKeep: true, mark: null })).toEqual({
      kind: 'message',
      text: FIRST_VISIT,
    });
    expect(readingOf(ctx, EMPTY_OVERLAY, { canKeep: false })).toEqual({ kind: 'message', text: NO_COPY });
  });

  it('lists the changes by kind, larger items first, with the sprint named', () => {
    const before = [1, 2, 3, 4, 5, 6].map((id) => story(id));
    const now = [
      story(1, { state_category: 'completed' }),
      story(2, { iteration: 'P\\S1' }),
      story(3, { iteration: 'P\\S3', points: 5 }),
      story(4, { iteration: 'P\\Backlog', points: null }),
      story(5, { state: 'Blocked' }),
      story(7, { iteration: 'P\\S1' }),
      workItem(8, { item_type: 'Feature', iteration: 'P' }),
    ];
    expect(lines(before, now)).toEqual([
      '1 finished: #1',
      '2 added to S1: #2, #7',
      '1 moved to another sprint: #3 to S3',
      '1 moved to Later: #4',
      '2 estimate changed: #3 from 3 to 5 pt, #4 from 3 pt to no points',
      '2 new: #8, #7',
      '1 newly blocked: #5',
      '1 no longer in this list: #6',
    ]);
    expect(lines(before, before)).toEqual([]);
  });

  it('says "No item changed" only when that is true', () => {
    const flagged = { ...profile, fields: { points: 'p', blocked_flag: 'b' } } as unknown as Profile;
    const texts = (a: Partial<WorkItem>, b: Partial<WorkItem>): string[] => {
      const r = read(context([story(1, a)], flagged), context([story(1, b)], flagged));
      return r.kind === 'changes' ? r.lines.map((l) => l.text) : [r.text];
    };
    const [closed, held] = [{ state: 'Closed', state_category: 'completed' as const }, { blocked_flag: true }];
    const resolved = { state: 'Resolved', state_category: 'resolved' as const };
    expect(texts({}, { ...resolved, ...held })).toEqual(['newly blocked', 'changed state']);
    expect(texts({}, { state: 'Blocked' })).toEqual(['newly blocked']);
    expect(texts({ state: 'Blocked' }, resolved)).toEqual(['no longer blocked', 'changed state']);
    expect(texts(held, closed)).toEqual(['finished']);
    expect(texts(closed, { ...closed, ...held })).toEqual(['newly blocked']);
    expect(texts({ ...closed, ...held }, { ...closed, state: 'Verified' })).toEqual([
      'no longer blocked',
      'changed state',
    ]);
    expect(lines([], [story(1, { state_category: 'removed' })])).toEqual(['1 new: #1', '1 removed: #1']);
  });

  it('is read aloud in one short text', () => {
    const [before, now] = [context([story(1), story(2)]), context([story(1, { points: 5 }), story(3)])];
    expect(spokenText(read(before, now), NOW)).toBe('3 changes since 7 Jan, 09:10.');
    expect(spokenText(read(before, before), NOW)).toBe('No item changed since 7 Jan, 09:10.');
  });

  it('never reads a change of profile, filter, team or lanes as a change of items', () => {
    const items = [story(1, { teams: ['A'] }), story(2, { teams: ['B'] }), story(3, { teams: ['A', 'B'] })];
    const before = context(items, profile, true);
    const lanesGone = context([items[0], items[2]] as WorkItem[], profile, true);
    expect(read(before, lanesGone)).toMatchObject({ kind: 'changes', lines: [] });
    const other = context(items, { ...profile, hidden_states: ['New'] }, true);
    expect(read(before, other)).toMatchObject({ kind: 'message', text: expect.stringContaining('Cannot assess') });
    const filtered = { ...EMPTY_OVERLAY, wiql_filter: 'x' };
    expect(read(before, before, filtered)).toMatchObject({ kind: 'message' });
  });

  it('cannot assess data older than the last reading, nor what the profile does not know', () => {
    const ctx = context([story(1)]);
    const older = context([story(1)], profile, false, new Date(NOW.getTime() - 60_000));
    expect(read(ctx, older)).toMatchObject({ kind: 'message', text: expect.stringContaining('older') });
    const bare = context([story(1)], {
      ...profile,
      blocked_states: [],
      fields: { points: null },
    } as unknown as Profile);
    expect(read(bare, bare)).toMatchObject({ notAssessed: expect.stringContaining('estimates') });
  });

  it('gives the day and time of the reading, with the year only when it is another one', () => {
    expect(sinceText('2026-12-21T09:10:00Z', new Date('2026-12-23T00:00:00Z'))).toBe('since 21 Dec, 09:10');
    expect(sinceText('2026-12-21T09:10:00Z', new Date('2027-01-02T00:00:00Z'))).toBe('since 21 Dec 2026, 09:10');
  });
});
