import { describe, expect, it, vi } from 'vitest';
import type { Iteration } from '../../api/generated/Iteration';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { buildMap } from '../../domain/mapModel';
import { DAY } from '../../domain/sprints';
import { primaryOnly } from '../../domain/teams';
import { workItem } from '../../testing/workItem';
import { buildLanes, laneGroups, owningTeam, sprintRows } from './lanes';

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

describe('sprintRows', () => {
  const sprint = (path: string, start: number, end: number) => ({
    path,
    name: path,
    start: start * DAY,
    end: end * DAY,
  });
  it('gives sprints that overlap a row each, and keeps sprints in a line on one', () => {
    const line = [sprint('A1', 0, 14), sprint('A2', 14, 28)];
    expect(sprintRows(line).count).toBe(1);
    expect(sprintRows([sprint('S1', 0, 15), sprint('S2', 14, 29)]).count).toBe(1);
    const mixed = [...line, sprint('B1', 0, 21), sprint('B2', 21, 42), sprint('C', 25, 30)];
    const { rows, count } = sprintRows(mixed);
    expect(count).toBe(3);
    for (const a of mixed)
      for (const b of mixed)
        if (a !== b && rows.get(a.path) === rows.get(b.path)) expect(a.end <= b.start || b.end <= a.start).toBe(true);
  });
});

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
      it_(1, { item_type: 'Feature', teams: ['A', 'B'] }),
      it_(2, { parent: 1, iteration: 'P\\B1', teams: ['A', 'B'] }),
      it_(3, { item_type: 'Feature', teams: ['A', 'B'] }),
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
    expect(pairs).toEqual([
      [1, 2, 'same'],
      [4, 3, null],
    ]);
  });

  it('gives each iteration in use one column when none has dates, and claims no order between them', () => {
    const undated = (list: Iteration[]) => list.map((s) => ({ ...s, start: null, finish: null }));
    const feature = (id: number, iteration: string, team: string) =>
      it_(id, { item_type: 'Feature', iteration, teams: [team] });
    const snap = snapshot(
      [
        feature(1, 'P\\B2', 'B'),
        feature(2, 'P\\A1', 'A'),
        feature(3, 'P\\A1', 'B'),
        feature(4, 'P\\A2', 'A'),
        feature(5, '', 'B'),
      ],
      {
        iterations: undated(a),
        teams: [
          { project: 'P', team: 'A', iterations: undated(a) },
          { project: 'P', team: 'B', iterations: undated(b) },
        ],
        dependencies: [
          { predecessor: 1, successor: 2 },
          { predecessor: 3, successor: 2 },
          { predecessor: 5, successor: 4 },
        ],
      },
    );
    const m = lanesOf(snap);
    expect(m.undated).toBe(true);
    expect(m.extras.map((x) => x.name)).toEqual(['A1', 'A2', 'B2', 'Unplanned']);
    expect(new Set(m.extras.map((x) => x.end - x.start)).size).toBe(1);
    expect(m.links.map((l) => [l.pred.card.id, l.succ.card.id, l.conflict])).toEqual([
      [1, 2, null],
      [3, 2, 'same'],
      [5, 4, 'unplanned'],
    ]);
  });

  it('claims no order between undated sprints when other sprints have dates', () => {
    const later = ['U1', 'U2'].map((name) => ({ path: `P\\${name}`, name, start: null, finish: null }));
    const snap = snapshot(
      [
        it_(1, { item_type: 'Feature', iteration: 'P\\U2', teams: ['A'] }),
        it_(2, { item_type: 'Feature', iteration: 'P\\U1', teams: ['B'] }),
        it_(3, { item_type: 'Feature', iteration: 'P\\B1', teams: ['B'] }),
        it_(4, { item_type: 'Feature', iteration: 'P\\A2', teams: ['A'] }),
      ],
      {
        iterations: [...a, ...later],
        dependencies: [
          { predecessor: 1, successor: 2 },
          { predecessor: 1, successor: 3 },
          { predecessor: 4, successor: 3 },
        ],
      },
    );
    const m = lanesOf(snap);
    expect(m.undated).toBe(false);
    expect(m.links.map((l) => [l.pred.card.id, l.succ.card.id, l.conflict])).toEqual([
      [1, 2, null],
      [1, 3, null],
      [4, 3, 'before'],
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

describe('laneGroups', () => {
  it("groups a lane's cards by their row item, ungrouped last, and not when rows and cards are the same level", () => {
    const snap = snapshot([
      it_(3, { iteration: 'P\\A1', teams: ['A'] }),
      it_(1, { item_type: 'Feature' }),
      it_(4, { item_type: 'Feature' }),
      it_(2, { parent: 1, iteration: 'P\\A1', teams: ['A'] }),
      it_(5, { parent: 1, iteration: 'P\\B1', teams: ['B'] }),
    ]);
    const model = buildMap(snap, profile, { groupLevel: 0, cardLevel: 1 });
    const m = buildLanes(snap, model, profile, '2026-01-20T00:00:00Z', false);
    const inA = laneGroups(
      m.cards.filter((c) => c.lane.team === 'A'),
      m.groups ?? [],
    );
    expect(inA.map((g) => [g.item?.id ?? null, g.cards.map((c) => c.card.id)])).toEqual([
      [1, [2]],
      [null, [3]],
    ]);
    expect(lanesOf(snap).groups).toBeNull();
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
    const main = primaryOnly(snap, profile, false);
    expect(main.items.map((i) => i.id)).toEqual([1, 2, 4]);
    expect(main.dependencies).toEqual([]);
    expect(main.outside_dependencies).toEqual([{ predecessor: 3, successor: 2 }]);
    expect(primaryOnly(snap, profile, true)).toBe(snap);
    expect(primaryOnly({ ...snap, teams: snap.teams.slice(0, 1) }, profile, false).items).toHaveLength(4);
  });
});
