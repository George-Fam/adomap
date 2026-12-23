import { expect, it, vi } from 'vitest';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import { workItem } from '../../testing/workItem';
import { viewContext } from '../context';
import { buildLanes, byStart } from './lanes';
import { plan } from './plan';

vi.stubEnv('TZ', 'UTC');

const profile = {
  levels: [
    { name: 'Features', types: ['Feature'] },
    { name: 'Stories', types: ['Story'] },
  ],
  hidden_types: [],
  hidden_states: [],
  blocked_states: [],
  dependency_types: [],
  fields: {},
} as unknown as Profile;

it('puts cards that start in the same sprint in backlog order, whatever sprint they are in themselves', () => {
  const snapshot = {
    items: [
      workItem(1, { item_type: 'Feature' }),
      workItem(2, { parent: 1, rank: 1, iteration: 'P\\S2' }),
      workItem(3, { item_type: 'Bug', parent: 2, iteration: 'P\\S1' }),
      workItem(4, { parent: 1, rank: 2, iteration: 'P\\S1' }),
      workItem(5, { parent: 1, rank: 0, iteration: 'P\\S2' }),
    ],
    dependencies: [],
    iterations: [
      { path: 'P\\S1', name: 'S1', start: '2026-01-05T00:00:00Z', finish: '2026-01-16T00:00:00Z' },
      { path: 'P\\S2', name: 'S2', start: '2026-01-19T00:00:00Z', finish: '2026-01-30T00:00:00Z' },
    ],
    warnings: [],
    teams: [],
  } as unknown as Snapshot;
  const ctx = viewContext(
    snapshot,
    { ...profile, dependency_types: ['Bug'] },
    null,
    { groupLevel: 0, cardLevel: 1 },
    true,
  );
  expect(plan(ctx).groups[0]?.rows.map((r) => r.card.id)).toEqual([2, 4, 5]);
  const lanes = buildLanes(snapshot, ctx.model, profile, '2026-01-06T00:00:00Z', true);
  expect([...lanes.cards].sort(byStart).map((c) => c.card.id)).toEqual([2, 4, 5]);
});
