import { describe, expect, it, vi } from 'vitest';
import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workItem } from '../../testing/workItem';
import { viewContext } from '../context';
import { overviewSignals } from '../overview/model';
import { atThreshold, buildAttention, filterRows } from './rank';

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
  fields: { points: 'p', changed_date: 'c', target_date: 't' },
} as unknown as Profile;

const ASOF = '2026-01-30T00:00:00Z';
const active = (id: number, over: Partial<WorkItem> = {}): WorkItem =>
  workItem(id, { parent: 100, points: 1, state_category: 'in_progress', changed: ASOF, ...over });

function build(items: WorkItem[], pairs: Array<[number, number]> = [], groupLevel = 0, cardLevel = 1) {
  const snapshot = {
    items: [workItem(100, { item_type: 'Feature' }), ...items],
    dependencies: pairs.map(([predecessor, successor]) => ({ predecessor, successor })),
    iterations: [{ path: 'P\\S1', name: 'S1', start: '2026-01-05T00:00:00Z', finish: '2026-01-16T00:00:00Z' }],
    warnings: [],
    calendar: null,
    teams: [],
    outside_dependencies: [],
    default_team: null,
    forecast_teams: [],
  };
  return buildAttention(viewContext(snapshot, profile, null, { groupLevel, cardLevel }, true));
}

describe('attention list', () => {
  it('gives one row per item with all its reasons, target before sprint', () => {
    const { rows } = build([
      active(1, { points: null, iteration: 'P\\S1', changed: '2026-01-10T00:00:00Z' }),
      active(2, { iteration: 'P\\S1', target: '2026-03-01' }),
    ]);
    expect(rows.map((r) => [r.item.id, r.reasons.map((x) => x.key)])).toEqual([
      [1, ['late', 'stale', 'noEstimate']],
      [2, ['leftIn']],
    ]);
  });

  it('names when an item is needed on the item waited on, and stays silent without a date', () => {
    const { rows } = build(
      [
        active(1, { target: '2026-02-04' }),
        active(2, { iteration: 'P\\S1', target: '2026-03-01' }),
        active(3, { target: '2026-02-04' }),
        active(4),
        workItem(5, { item_type: 'Task', parent: 4, target: '2026-01-07' }),
      ],
      [
        [1, 2],
        [3, 4],
        [5, 2],
      ],
    );
    const risks = rows.flatMap((r) => r.reasons.filter((x) => x.key === 'risk').map((x) => [r.item.id, x.text]));
    expect(risks).toEqual([
      [1, 'Needed by 2026-01-05 for #2, target is 30 days later'],
      [4, '#5 inside: needed by 2026-01-05 for #2, target is 2 days later'],
    ]);
  });

  it('orders by open items waiting, then days late, then days without a change', () => {
    const old = '2026-01-01T00:00:00Z';
    const { rows } = build(
      [
        active(1, { changed: old }),
        active(2, { target: '2026-01-20' }),
        active(3, { target: '2026-01-10' }),
        active(4, { points: null }),
        active(5, { changed: '2026-01-10T00:00:00Z' }),
        active(6),
        active(7),
        active(8, { state_category: 'completed' }),
      ],
      [
        [4, 6],
        [6, 7],
        [7, 8],
      ],
    );
    expect(rows.map((r) => r.item.id)).toEqual([4, 3, 2, 1, 5]);
    expect(rows[0]?.waiting).toEqual([6, 7]);
  });

  it('lets the story stand in for a linked task, and never counts the task', () => {
    const task = (id: number, parent: number, over: Partial<WorkItem> = {}): WorkItem =>
      workItem(id, { item_type: 'Task', parent, ...over });
    const items = [active(1, { points: null }), active(2)];
    expect(build([...items, task(11, 1), task(21, 2)], [[11, 21]]).rows[0]?.waiting).toEqual([2]);
    const closed = task(11, 1, { state_category: 'completed' });
    expect(build([...items, closed, task(21, 2)], [[11, 21]]).rows[0]?.waiting).toEqual([]);
  });

  it('follows the chain through an open task inside a finished story, without counting it', () => {
    const task = workItem(21, { item_type: 'Task', parent: 2 });
    const story = active(2, { state_category: 'completed' });
    const items = [active(1, { points: null }), story, task, active(3)];
    const links: Array<[number, number]> = [
      [1, 21],
      [21, 3],
    ];
    expect(build(items, links).rows[0]?.waiting).toEqual([3]);
    const closed = items.map((it) => (it === task ? { ...task, state_category: 'completed' as const } : it));
    expect(build(closed, links).rows[0]?.waiting).toEqual([]);
  });

  it('lists only items of the team in scope, never a parent of another team loaded for context', () => {
    const late = { target: '2026-01-20', changed: '2026-01-01T00:00:00Z', blocked_flag: true };
    const parent = (id: number, teams: string[]): WorkItem =>
      active(id, { item_type: 'Feature', parent: null, points: null, teams, ...late });
    const items = [
      parent(1, ['Blue']),
      parent(2, ['Red']),
      ...[1, 2].map((p) => active(p + 10, { parent: p, state_category: 'completed', teams: ['Red'] })),
    ];
    const snapshot = {
      items,
      dependencies: [],
      iterations: [],
      warnings: [],
      calendar: null,
      teams: [{ project: 'P', team: 'Red', iterations: [] }],
      outside_dependencies: [],
      default_team: null,
      forecast_teams: [],
    };
    const flagged = { ...profile, fields: { ...profile.fields, blocked_flag: 'b' } };
    const at = (wholeProject: boolean) =>
      viewContext(snapshot, flagged, null, { groupLevel: 0, cardLevel: 0 }, wholeProject);
    const listed = (wholeProject: boolean) => {
      const { rows, nearlyDone, held } = buildAttention(at(wholeProject));
      const { late, stale, heldUp, done } = overviewSignals(at(wholeProject));
      return {
        attention: [rows, nearlyDone, held.blocked].map((l) => l.map((r) => r.item.id)),
        overview: [late.count, stale.count, heldUp.count, done.count],
      };
    };
    expect(listed(false)).toEqual({ attention: [[2], [2], [2]], overview: [1, 1, 1, 1] });
    expect(listed(true)).toEqual({
      attention: [
        [1, 2],
        [1, 2],
        [1, 2],
      ],
      overview: [2, 2, 2, 2],
    });
  });

  it('with rows and cards on one level, calls only a card without a parent an orphan', () => {
    const items = [active(1), active(2, { parent: null })];
    const orphans = (groupLevel: number) =>
      filterRows(build(items, [], groupLevel).rows, 'orphan').map((r) => [r.item.id, r.reasons.map((x) => x.key)]);
    expect(orphans(1)).toEqual([[2, ['orphan']]]);
    expect(orphans(1)).toEqual(orphans(0));
  });

  it('calls no card of the top level an orphan: nothing can be above it', () => {
    expect(filterRows(build([], [], 0, 0).rows, 'orphan')).toEqual([]);
  });

  it('sorts a filter by its own number, and follows the stale threshold', () => {
    const { rows } = build(
      [
        active(1, { changed: '2026-01-20T00:00:00Z' }),
        active(2, { changed: '2026-01-02T00:00:00Z' }),
        active(3, { points: null }),
      ],
      [[1, 3]],
    );
    expect(rows.map((r) => r.item.id)).toEqual([1, 2, 3]);
    expect(filterRows(rows, 'stale').map((r) => r.item.id)).toEqual([2, 1]);
    expect(atThreshold(rows, 14).map((r) => r.item.id)).toEqual([2, 3]);
  });
});
