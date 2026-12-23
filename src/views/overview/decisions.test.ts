import { describe, expect, it, vi } from 'vitest';
import type { Profile } from '../../api/generated/Profile';
import { workItem } from '../../testing/workItem';
import { DEFAULT_STALE_DAYS } from '../attention/model';
import { atThreshold, buildAttention } from '../attention/rank';
import { viewContext } from '../context';
import { decisions } from './decisions';

vi.stubEnv('TZ', 'UTC');

const profile = {
  levels: [
    { name: 'Features', types: ['Feature'] },
    { name: 'Stories', types: ['Story'] },
  ],
  hidden_types: [],
  hidden_states: [],
  blocked_states: ['Blocked'],
  dependency_types: [],
  fields: { points: 'p', changed_date: null, target_date: 't' },
} as unknown as Profile;

const NOW = '2026-01-30T00:00:00Z';
const ctx = viewContext(
  {
    items: Array.from({ length: 8 }, (_, i) =>
      workItem(i + 1, { state: 'Blocked', state_category: 'in_progress', points: 1, target: `2026-01-1${i}` }),
    ),
    dependencies: [],
    iterations: [],
    warnings: [],
    calendar: null,
    teams: [],
    outside_dependencies: [],
    default_team: null,
    forecast_teams: [],
  },
  profile,
  Date.parse(NOW) / 1000,
  { groupLevel: 0, cardLevel: 1 },
  true,
);

describe('needs a decision', () => {
  it('is the top of the Attention list without the snoozed items, and names checks that cannot run', () => {
    const list = atThreshold(buildAttention(ctx).rows, DEFAULT_STALE_DAYS).map((r) => r.item.id);
    const [first, ...rest] = list;
    const snoozes = { [String(first)]: { kind: 'weeks' as const, until: '2026-02-10T00:00:00Z', changed: null } };
    const d = decisions(ctx, snoozes, NOW);
    expect(d.rows.map((r) => r.item.id)).toEqual(rest.slice(0, 5));
    expect([d.total, d.snoozed]).toEqual([7, 1]);
    expect(d.notChecked).toMatch(/^Not checked: /);
  });
});
