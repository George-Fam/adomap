import { describe, expect, it, vi } from 'vitest';
import type { Iteration } from '../../api/generated/Iteration';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { buildMap } from '../../domain/mapModel';
import { primaryOnly } from '../../domain/teams';
import { workItem } from '../../testing/workItem';
import { buildLanes, owningTeam } from './lanes';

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
} as unknown as Profile;

const sprint = (path: string, start: string, finish: string): Iteration => ({
  path,
  name: path.split('\\').pop() ?? path,
  start: `${start}T00:00:00Z`,
  finish: `${finish}T00:00:00Z`,
});
// Team A on two-week sprints, team B on three-week ones, a week out of step.
const a = [sprint('P\\A1', '2026-01-05', '2026-01-16'), sprint('P\\A2', '2026-01-19', '2026-01-30')];
const b = [sprint('P\\B1', '2026-01-12', '2026-01-30'), sprint('P\\B2', '2026-02-02', '2026-02-20')];

const it_ = (id: number, over: Partial<WorkItem>): WorkItem => workItem(id, { title: `Item ${id}`, ...over });

function snapshot(items: WorkItem[], over: Partial<Snapshot> = {}): Snapshot {
  return {
    items,
    dependencies: [],
    iterations: a,
    warnings: [],
    calendar: null,
    teams: [
      { project: 'P', team: 'A', iterations: a },
      { project: 'P', team: 'B', iterations: b },
    ],
    outside_dependencies: [],
    default_team: null,
    forecast_teams: [],
    ...over,
  };
}

const lanesOf = (snap: Snapshot, whole = false) => {
  const model = buildMap(snap, profile, { groupLevel: 0, cardLevel: 0 });
  return buildLanes(snap, model, profile, '2026-01-20T00:00:00Z', whole);
};

describe('owningTeam', () => {
  it('takes the team whose sprints hold the work, else the fewest members, else the first', () => {
    const size = new Map([
      ['A', 40],
      ['B', 5],
      ['C', 5],
    ]);
    expect(owningTeam(['A', 'B'], new Map([['A', 2]]), size)).toBe('A');
    expect(
      owningTeam(
        ['A', 'B'],
        new Map([
          ['A', 1],
          ['B', 3],
        ]),
        size,
      ),
    ).toBe('B');
    expect(owningTeam(['A', 'B', 'C'], new Map(), size)).toBe('B');
    expect(owningTeam(['C', 'B'], new Map(), size)).toBe('C');
    expect(owningTeam([], new Map(), size)).toBeNull();
  });
});

describe('buildLanes', () => {
  it('puts each card in one owning lane, with the others it is also in', () => {
    const snap = snapshot([
      // In both scopes, its stories in B's sprints: owned by B, also in A.
      it_(1, { item_type: 'Feature', teams: ['A', 'B'] }),
      it_(2, { parent: 1, iteration: 'P\\B1', teams: ['A', 'B'] }),
      // In both scopes, no sprint of either: the fewer members (B has fewer).
      it_(3, { item_type: 'Feature', teams: ['A', 'B'] }),
      // A context parent without a team: its stories' team.
      it_(4, { item_type: 'Feature' }),
      it_(5, { parent: 4, iteration: 'P\\A2', teams: ['A'] }),
      it_(6, { teams: ['A'] }),
    ]);
    const m = lanesOf(snap);
    const owner = (id: number) => m.cards.find((c) => c.card.id === id);
    expect(m.lanes.map((l) => l.team)).toEqual(['A', 'B']);
    expect(owner(1)?.lane.team).toBe('B');
    expect(owner(1)?.alsoIn).toEqual(['A']);
    expect(owner(3)?.lane.team).toBe('B');
    expect(owner(4)?.lane.team).toBe('A');
    expect(owner(4)?.alsoIn).toEqual([]);
    // Dates from the sprints of any lane: B1 runs 12 to 30 January.
    expect(owner(1)?.from).toBe(Date.parse('2026-01-12T00:00:00Z'));
    expect(owner(1)?.to).toBe(Date.parse('2026-01-31T00:00:00Z'));
    expect(owner(3)?.from).toBeNull();
    expect(m.axis).toEqual({ start: Date.parse('2026-01-05T00:00:00Z'), end: Date.parse('2026-02-21T00:00:00Z') });
  });

  it('links cards across lanes, red when the successor starts before the predecessor ends', () => {
    const snap = snapshot(
      [
        it_(1, { item_type: 'Feature', iteration: 'P\\B1', teams: ['B'] }),
        it_(2, { item_type: 'Feature', iteration: 'P\\A2', teams: ['A'] }),
        it_(3, { item_type: 'Feature', iteration: 'P\\B2', teams: ['B'] }),
        it_(4, { item_type: 'Feature', iteration: 'P\\A1', teams: ['A'] }),
      ],
      {
        dependencies: [
          { predecessor: 1, successor: 2 },
          { predecessor: 4, successor: 3 },
          { predecessor: 1, successor: 3 },
        ],
      },
    );
    const m = lanesOf(snap);
    const pairs = m.links.map((l) => [l.pred.card.id, l.succ.card.id, l.conflict]);
    // B1 ends 30 January, A2 starts the 19th, during B1: same sprint. A1 ends before B2. 1 -> 3 is in one lane.
    expect(pairs).toEqual([
      [1, 2, 'same'],
      [4, 3, null],
    ]);
  });

  it('marks dependencies outside the selected teams on the card they roll up to', () => {
    const snap = snapshot(
      [it_(1, { item_type: 'Feature', teams: ['A'] }), it_(2, { parent: 1, iteration: 'P\\A1', teams: ['A'] })],
      {
        outside_dependencies: [
          { predecessor: 900, successor: 2 },
          { predecessor: 1, successor: 901 },
        ],
      },
    );
    const card = lanesOf(snap).cards[0];
    expect(card?.waitsOn).toEqual([900]);
    expect(card?.blocks).toEqual([901]);
  });

  it('adds an Other lane for the whole project, for items no selected team holds', () => {
    const snap = snapshot([
      it_(1, { item_type: 'Feature', iteration: 'P\\A1', teams: ['A'] }),
      it_(2, { item_type: 'Feature' }),
    ]);
    const m = lanesOf(snap, true);
    expect(m.lanes.map((l) => (l.other ? 'Other' : l.team))).toEqual(['A', 'B', 'Other']);
    expect(m.cards.find((c) => c.card.id === 2)?.lane.other).toBe(true);
  });
});

describe('primaryOnly', () => {
  it("keeps the primary team's items and their parents; links to other lanes become outside", () => {
    const snap = snapshot(
      [
        it_(1, { item_type: 'Feature' }),
        it_(2, { parent: 1, teams: ['A'] }),
        it_(3, { teams: ['B'] }),
        it_(4, { teams: ['A', 'B'] }),
      ],
      { dependencies: [{ predecessor: 3, successor: 2 }], outside_dependencies: [{ predecessor: 3, successor: 77 }] },
    );
    const main = primaryOnly(snap, false);
    expect(main.items.map((i) => i.id)).toEqual([1, 2, 4]);
    expect(main.dependencies).toEqual([]);
    expect(main.outside_dependencies).toEqual([{ predecessor: 3, successor: 2 }]);
    // The whole project, or a snapshot without lanes, is shown as it is.
    expect(primaryOnly(snap, true)).toBe(snap);
    expect(primaryOnly({ ...snap, teams: snap.teams.slice(0, 1) }, false).items).toHaveLength(4);
  });
});
