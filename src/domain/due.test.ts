import { describe, expect, it, vi } from 'vitest';
import type { WorkItem } from '../api/generated/WorkItem';
import { workItem } from '../testing/workItem';
import { openItemLinks } from './linkItems';
import { dueCheck, inAttention, isRisk, linkJudge, sprintsByPath, targetOf } from './due';

// Fixtures are UTC instants; the zone rules are tested in sprints.test.ts.
vi.stubEnv('TZ', 'UTC');

const sprints = sprintsByPath([
  { path: 'P\\S1', name: 'S1', start: '2026-09-21T00:00:00Z', finish: '2026-10-02T00:00:00Z' },
  { path: 'P\\S2', name: 'S2', start: '2026-10-05T00:00:00Z', finish: '2026-10-16T00:00:00Z' },
  { path: 'P\\Later', name: 'Later', start: null, finish: null },
]);
const NOW = '2026-10-20T12:00:00Z';

describe('targetOf', () => {
  const target = (over: Partial<WorkItem>) => targetOf(workItem(1, over), sprints);

  it('takes the target date field first', () => {
    const own = { target: '2026-11-01T00:00:00Z', iteration: 'P\\S1' };
    expect(target(own)).toEqual({ date: '2026-11-01T00:00:00Z', sprint: null, why: null });
    expect(dueCheck(workItem(1, own), sprints, NOW)).toMatchObject({ late: null, known: true });
  });

  it('else takes the end of the own sprint, and names it', () => {
    expect(target({ iteration: 'P\\S1' })).toEqual({ date: '2026-10-02T00:00:00Z', sprint: 'S1', why: null });
    expect(dueCheck(workItem(1, { iteration: 'P\\S1' }), sprints, NOW).late).toMatchObject({ days: 18, sprint: 'S1' });
  });

  it('else cannot assess, and says what is missing', () => {
    expect(target({ iteration: 'P' })).toEqual({ date: null, sprint: null, why: 'noSprint' });
    expect(target({ iteration: 'P\\Later' })).toEqual({ date: null, sprint: 'Later', why: 'noDates' });
    expect(target({ iteration: 'P\\Other\\T1' })).toEqual({ date: null, sprint: 'T1', why: 'notLoaded' });
    expect(dueCheck(workItem(1, { iteration: 'P\\Later' }), sprints, NOW).known).toBe(false);
  });
});

describe('linkJudge', () => {
  const judge = (items: WorkItem[], linkItems = new Map<number, WorkItem>()) =>
    linkJudge({ byId: new Map(items.map((it) => [it.id, it])), linkItems, sprints });
  const check = (pred: Partial<WorkItem>, succ: Partial<WorkItem>) =>
    judge([workItem(1, pred), workItem(2, succ)])(1, 2);
  const target = '2026-10-14T00:00:00Z';

  it('is a risk only when the target is after the start of the sprint of the waiting item', () => {
    const late = check({ target }, { iteration: 'P\\S2' });
    expect(late).toMatchObject({ neededBy: { date: '2026-10-05T00:00:00Z', sprint: 'S2' }, days: 9 });
    expect(late && isRisk(late)).toBe(true);
    const sameDay = check({ target: '2026-10-05T00:00:00Z' }, { iteration: 'P\\S2' });
    expect(sameDay?.days).toBe(0);
    expect(sameDay && isRisk(sameDay)).toBe(false);
    expect(check({ iteration: 'P\\S1' }, { iteration: 'P\\S2' })?.days).toBe(-3);
  });

  it('has nothing to compare without a dated sprint for the waiting item, or without a target', () => {
    // The target date of the waiting item is no needed-by date.
    expect(check({ target }, { iteration: 'P', target })).toMatchObject({ neededBy: { why: 'noSprint' }, days: null });
    expect(check({ target }, { iteration: 'P\\Later' })).toMatchObject({ neededBy: { why: 'noDates' }, days: null });
    expect(check({ target }, { iteration: 'P\\T1' })).toMatchObject({ neededBy: { why: 'notLoaded' }, days: null });
    const open = check({}, { iteration: 'P\\S2' });
    expect(open).toMatchObject({ target: { why: 'noSprint' }, days: null });
    expect(open && isRisk(open)).toBe(false);
  });

  it('drops a link once either item is done', () => {
    expect(check({ target, state_category: 'completed' }, { iteration: 'P\\S2' })).toBeNull();
    expect(check({ target }, { iteration: 'P\\S2', state_category: 'removed' })).toBeNull();
  });

  it('keeps the exact task a link points to, reported on the story around it', () => {
    const story = workItem(1, { iteration: 'P\\S1', state_category: 'completed' });
    const task = workItem(10, { item_type: 'Task', parent: 1, target });
    const waits = workItem(2, { iteration: 'P\\S2' });
    const byId = new Map([story, waits].map((it) => [it.id, it]));
    const { exact } = openItemLinks([{ predecessor: 10, successor: 2 }], { byId, linkItems: new Map([[10, task]]) });
    expect(exact).toEqual([{ pred: 10, succ: 2, row: 1 }]);
    const dates = judge([story, waits], new Map([[10, task]]));
    expect(dates(10, 2)?.days).toBe(9);
    expect(dates(1, 2)).toBeNull();
  });

  it('keeps a link inside one sprint out of Attention, but not one with a target date', () => {
    const listed = (pred: Partial<WorkItem>) => {
      const d = check(pred, { iteration: 'P\\S2' });
      return d && inAttention(d);
    };
    expect(listed({ iteration: 'P\\S2' })).toBe(false);
    expect(listed({ iteration: 'P\\S2', target })).toBe(true);
  });

  it('takes the earliest sprint with open work inside a waiting item without a sprint', () => {
    const items = [
      workItem(1, { target }),
      workItem(2, { iteration: 'P' }),
      workItem(3, { parent: 2, iteration: 'P\\S1', state_category: 'completed' }),
      workItem(4, { parent: 2, iteration: 'P\\S2' }),
    ];
    expect(judge(items)(1, 2)).toMatchObject({ planned: 4, days: 9 });
    const elsewhere = [...items.slice(0, 3), workItem(4, { parent: 2, iteration: 'P\\T1' })];
    expect(judge(elsewhere)(1, 2)).toMatchObject({ planned: 4, neededBy: { why: 'notLoaded' }, days: null });
  });

  it('names the first item of the backlog when two start on the same day, in any load order', () => {
    const inside = [
      workItem(4, { parent: 2, iteration: 'P\\S2', rank: 9 }),
      workItem(5, { parent: 2, iteration: 'P\\S2', rank: 1 }),
    ];
    for (const order of [inside, [...inside].reverse()])
      expect(judge([workItem(1, { target }), workItem(2, { iteration: 'P' }), ...order])(1, 2)?.planned).toBe(5);
  });

  it('does not rule a risk out for a waiting item in a sprint without dates when dates inside it are not loaded', () => {
    const later = [workItem(1, { target }), workItem(2, { iteration: 'P\\Later' })];
    expect(judge(later)(1, 2)).toMatchObject({ planned: 2, neededBy: { why: 'noDates' } });
    const inside = workItem(3, { parent: 2, iteration: 'P\\Other\\T1' });
    expect(judge([...later, inside])(1, 2)).toMatchObject({ planned: 3, neededBy: { why: 'notLoaded' }, days: null });
  });
});
