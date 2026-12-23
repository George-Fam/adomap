import { describe, expect, it } from 'vitest';
import { workItem } from '../../testing/workItem';
import { mapColumns, type MapModel } from '../mapModel';
import type { PaceInput } from './input';
import { noPointedItems, teamVelocities } from './velocity';

const sprint = (name: string) => ({
  path: `P\\${name}`,
  name,
  start: '2026-01-05T00:00:00Z',
  finish: '2026-01-16T00:00:00Z',
});
const [S1, SB] = [sprint('S1'), sprint('SB')];

function input(items: ReturnType<typeof workItem>[], combined: (typeof S1)[], teams?: PaceInput['teams']): PaceInput {
  const columns = mapColumns(combined);
  const cells = columns.map((c) =>
    items.filter((it) => (c.path === null ? !combined.some((i) => i.path === it.iteration) : it.iteration === c.path)),
  );
  return {
    model: { columns, groups: [{ item: null, cells }] } as unknown as MapModel,
    profile: { blocked_states: [] },
    asOf: '2026-02-01T00:00:00Z',
    sprint: 0,
    usePoints: true,
    visible: () => true,
    teams,
  } as unknown as PaceInput;
}
const teams = (owner: [number, string][]): PaceInput['teams'] => ({
  fallback: 'Alpha',
  teams: [
    { team: 'Alpha', iterations: [S1] },
    { team: 'Beta', iterations: [SB] },
  ],
  owner: new Map(owner),
});
const done = { state: 'Closed', state_category: 'completed' } as const;

describe('noPointedItems', () => {
  it('is true when sprints hold items and none has points, false with points or without items', () => {
    const none = [workItem(1, { iteration: S1.path }), workItem(2, { iteration: S1.path, points: 0 })];
    expect(noPointedItems(input(none, [S1]))).toBe(true);
    expect(noPointedItems(input([...none, workItem(3, { iteration: S1.path, points: 3 })], [S1]))).toBe(false);
    expect(noPointedItems(input([], [S1]))).toBe(false);
  });

  it('ignores hidden and removed items and the unplanned column', () => {
    const hidden = input([workItem(1, { iteration: S1.path, points: 5 }), workItem(2, { iteration: S1.path })], [S1]);
    expect(noPointedItems({ ...hidden, visible: (id) => id !== 1 })).toBe(true);
    const removed = [
      workItem(1, { iteration: S1.path }),
      workItem(2, { iteration: S1.path, points: 5, state_category: 'removed' }),
    ];
    expect(noPointedItems(input(removed, [S1]))).toBe(true);
    expect(noPointedItems(input([workItem(1, { iteration: S1.path }), workItem(2, { points: 5 })], [S1]))).toBe(true);
  });

  it('judges each team on its own sprints, as its chart is drawn', () => {
    // Beta's done item sits in a sprint that is no column of the combined model.
    const items = [workItem(1, { iteration: S1.path }), workItem(2, { iteration: SB.path, points: 5, ...done })];
    const t = teams([[2, 'Beta']]);
    expect(teamVelocities(input(items, [S1], t))?.length).toBe(2);
    expect(noPointedItems(input(items, [S1], t))).toBe(false);
  });

  it('is true when only a team without a combined sprint column has items, none pointed', () => {
    const items = [workItem(2, { iteration: SB.path })];
    expect(noPointedItems(input(items, [S1], teams([[2, 'Beta']])))).toBe(true);
  });

  it('looks only at the sprints the chart draws', () => {
    // S1 is finished and unpointed; the future sprint holds the only points.
    const FUT = { path: 'P\\SF', name: 'SF', start: '2026-03-01T00:00:00Z', finish: '2026-03-14T00:00:00Z' };
    const a = [workItem(1, { iteration: S1.path }), workItem(2, { iteration: FUT.path, points: 5 })];
    expect(noPointedItems(input(a, [S1, FUT]))).toBe(true);
    // A sprint older than `last` is not drawn either.
    const old = [workItem(1, { iteration: S1.path, points: 5 }), workItem(2, { iteration: SB.path })];
    expect(noPointedItems(input(old, [S1, SB]), 1)).toBe(true);
    expect(noPointedItems(input(old, [S1, SB]))).toBe(false);
  });

  it('keeps the empty state when no sprint is drawn', () => {
    const FUT = { path: 'P\\SF', name: 'SF', start: '2026-03-01T00:00:00Z', finish: '2026-03-14T00:00:00Z' };
    expect(noPointedItems(input([workItem(1, { iteration: FUT.path })], [FUT]))).toBe(false);
  });
});
