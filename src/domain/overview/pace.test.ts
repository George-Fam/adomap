import { describe, expect, it, vi } from 'vitest';
import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import type { Profile } from '../../api/generated/Profile';
import type { MapColumn, MapModel } from '../mapModel';
import type { PaceInput } from '../pace/input';
import { PACE_WORD, sprintPace } from './pace';

// Fixtures are UTC instants; the zone rules are tested in src/domain/sprints.test.ts.
vi.stubEnv('TZ', 'UTC');

const profile = {
  blocked_states: [],
  hidden_types: [],
  levels: [
    { name: 'Features', types: ['Feature'] },
    { name: 'Stories', types: ['Story'] },
  ],
  fields: { points: 'Points' },
} as unknown as Profile;
const DAY = 86_400_000;
// Sprint k: two weeks from Monday 5 Jan 2026.
const start = (k: number): number => Date.parse('2026-01-05T00:00:00Z') + (k - 1) * 14 * DAY;
const iso = (ms: number): string => new Date(ms).toISOString();
const col = (k: number): MapColumn => ({
  path: `P\\Sprint ${k}`,
  name: `Sprint ${k}`,
  start: iso(start(k)),
  finish: iso(start(k) + 11 * DAY),
});
const columns = Array.from({ length: 9 }, (_, k) => col(k + 1));
// On the third day of sprint 9.
const input: PaceInput = {
  model: {
    columns,
    groups: [],
    groupLevel: 0,
    cardLevel: 1,
    waves: null,
    cycles: [],
    edges: [],
  } as unknown as MapModel,
  profile,
  links: { before: new Map(), after: new Map() },
  asOf: iso(start(9) + 2 * DAY + 3_600_000),
  calendar: null,
  sprint: 8,
  usePoints: true,
  visible: () => true,
};

/** One 10-point story in sprint `k`, closed at noon on the given day of its sprint (null: never). */
const answer = (k: number, closedDay: number | null, instants: readonly string[]): HistorySnapshot[] =>
  instants.map((instant) => ({
    instant,
    past: true,
    items: [
      {
        id: k,
        title: `Story ${k}`,
        item_type: 'Story',
        state: 'x',
        state_category:
          closedDay !== null && Date.parse(instant) >= start(k) + (closedDay + 0.5) * DAY ? 'completed' : 'proposed',
        points: 10,
        iteration: `P\\Sprint ${k}`,
        parent: null,
        blocked_flag: false,
      },
    ],
    predecessors: [],
    dependencies: [],
  }));

/** History where every past sprint closes its story on day 4, and sprint 9 on `day9`. */
const loader =
  (day9: number | null, fail: (r: HistoryRequest) => boolean = () => false) =>
  async (r: HistoryRequest): Promise<HistorySnapshot[] | null> => {
    if (fail(r)) return null;
    const k = Number(/Sprint (\d+)/.exec(r.iteration ?? '')?.[1]);
    return answer(k, k === 9 ? day9 : 4, r.instants);
  };

describe('sprintPace', () => {
  it('is the usual-pace verdict of the sprint', async () => {
    const on = await sprintPace(input, [], loader(null), false);
    expect(on).toMatchObject({ kind: 'verdict', sprint: 'Sprint 9', status: { pace: 'on' } });
    const ahead = await sprintPace(input, [], loader(0), false);
    expect(ahead).toMatchObject({ kind: 'verdict', status: { pace: 'ahead' } });
    expect(PACE_WORD.ahead).toBe('Ahead');
  });

  it('says why there is no verdict', async () => {
    expect(await sprintPace({ ...input, usePoints: false }, [], loader(null), false)).toMatchObject({
      kind: 'none',
      note: 'The burndown needs story points; this profile has no points field.',
    });
    const failed = await sprintPace(
      input,
      [],
      loader(null, (r) => r.iteration === 'P\\Sprint 9'),
      false,
    );
    expect(failed).toEqual({ kind: 'none', sprint: 'Sprint 9', note: 'Could not load the sprint history.' });
    const noPast = await sprintPace(
      input,
      [],
      loader(null, (r) => r.iteration !== 'P\\Sprint 9'),
      false,
    );
    expect(noPast).toMatchObject({ kind: 'none', note: expect.stringContaining('No usual sprint') });
  });
});
