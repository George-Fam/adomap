import { describe, expect, it } from 'vitest';
import type { Profile } from '../../src/api/generated/Profile';
import { workItem } from '../../src/testing/workItem';
import type { SnapshotDoc } from './cli';
import { runTool, TOOLS } from './tools';

const profile = {
  name: 'Synthetic',
  levels: [
    { name: 'Features', types: ['Feature'] },
    { name: 'Stories', types: ['Story'] },
  ],
  hidden_types: [],
  hidden_states: [],
  blocked_states: ['Blocked'],
  dependency_types: [],
  fields: { points: 'Points' },
} as unknown as Profile;

const doc: SnapshotDoc = {
  format: 1,
  app_version: '0.0.0',
  project: { id: 'p1', name: 'Demo', team: '' },
  profile,
  profile_source: 'pinned',
  overlay: { wiql_filter: '', area_path: '', hidden_types: [], hidden_states: [] },
  fetched_at: 1_767_225_600,
  refreshed: false,
  snapshot: {
    items: [
      workItem(1, { item_type: 'Feature', title: 'Feature one' }),
      workItem(2, { parent: 1, state: 'Closed', state_category: 'completed' }),
      workItem(3, { parent: 1, state: 'Blocked', state_category: 'in_progress', changed: '2026-01-01T00:00:00Z' }),
      workItem(4, { parent: 1, points: 3 }),
    ],
    dependencies: [
      { predecessor: 2, successor: 3 },
      { predecessor: 3, successor: 4 },
    ],
    iterations: [],
    warnings: [],
    calendar: null,
    teams: [],
    outside_dependencies: [],
    default_team: null,
    forecast_teams: [],
  },
};

const run = async (name: string, args: Record<string, unknown> = {}, from = doc): Promise<Record<string, unknown>> => {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(name);
  return (await runTool(tool, from, args)) as Record<string, unknown>;
};

describe('tools on a synthetic snapshot', () => {
  it('get_waves: open cards by wave, and the ready ones', async () => {
    const out = await run('get_waves');
    expect(out.project).toEqual({ id: 'p1', name: 'Demo' });
    expect(out.waves).toEqual([
      { wave: 1, open: 1, items: [{ id: 3, title: 't3', type: 'Story', state: 'Blocked' }], more: 0 },
      { wave: 2, open: 1, items: [{ id: 4, title: 't4', type: 'Story', state: 'New', points: 3 }], more: 0 },
    ]);
    expect(out.ready).toEqual([{ id: 3, title: 't3', type: 'Story', state: 'Blocked' }]);
  });

  it('get_rollup: says when a group is late or blocked itself, beside the items below it', async () => {
    const tool = TOOLS.find((t) => t.name === 'get_rollup');
    if (!tool) throw new Error('get_rollup');
    const ended = [{ path: 'P\\S1', name: 'S1', start: '2025-11-03T00:00:00Z', finish: '2025-11-14T00:00:00Z' }];
    const items = doc.snapshot.items.map((it) => (it.id === 1 ? { ...it, iteration: 'P\\S1', state: 'Blocked' } : it));
    const late = { ...doc, snapshot: { ...doc.snapshot, items, iterations: ended } };
    const { groups } = (await runTool(tool, late, {})) as { groups: object[] };
    expect(groups).toEqual([
      expect.objectContaining({
        late: 0,
        itself_late: true,
        blocked: 1,
        itself_blocked: true,
        itself_open_dependency: false,
      }),
    ]);
  });

  it('get_rollup and get_project_summary: count a story under a story once, with its parent', async () => {
    const items = [
      workItem(1, { item_type: 'Feature' }),
      workItem(2, { parent: 1, points: 2 }),
      workItem(3, { parent: 2, points: 3 }),
      workItem(4, { parent: 1, state_category: 'completed', closed: '2025-11-10T00:00:00Z', points: 1 }),
    ];
    const iterations = [{ path: 'P\\S1', name: 'S1', start: '2025-11-03T00:00:00Z', finish: '2025-11-14T00:00:00Z' }];
    const nested = (unit: 'points' | 'count') => ({
      ...doc,
      project: { ...doc.project, team_units: { '': unit } },
      snapshot: { ...doc.snapshot, items, iterations, dependencies: [] },
    });
    expect((await run('get_rollup', {}, nested('points'))).groups).toEqual([
      expect.objectContaining({ count: 3, points: 6, done_points: 1 }),
    ]);
    const summary = async (unit: 'points' | 'count') => (await run('get_project_summary', {}, nested(unit))).forecast;
    expect(await summary('points')).toMatchObject({ unit: 'pts', remaining: 5, sprints_left: 5 });
    expect(await summary('count')).toMatchObject({ unit: 'items', remaining: 2, sprints_left: 2 });
  });

  it('get_waves: with links that join no two cards, every open card is in wave 1 and ready', async () => {
    const tool = TOOLS.find((t) => t.name === 'get_waves');
    if (!tool) throw new Error('get_waves');
    const groupLink = { ...doc, snapshot: { ...doc.snapshot, dependencies: [{ predecessor: 1, successor: 4 }] } };
    const out = (await runTool(tool, groupLink, {})) as Record<string, unknown>;
    expect(out.waves).toEqual([
      {
        wave: 1,
        open: 2,
        items: [
          { id: 3, title: 't3', type: 'Story', state: 'Blocked' },
          { id: 4, title: 't4', type: 'Story', state: 'New', points: 3 },
        ],
        more: 0,
      },
    ]);
    expect(out.ready_count).toBe(2);
    expect(out.note).toMatch(/No dependency links between cards/);
  });

  it('get_blockers: what a blocked card holds up, and who waits on an open predecessor', async () => {
    const out = (await run('get_blockers')) as {
      blocked: { items: Array<{ id: number; holds_up: number; parent: string | null }> };
      waiting_on_predecessors: { items: Array<{ id: number; open_predecessors: Array<{ id: number }> }> };
      external_dependencies: { off: string };
    };
    expect(out.blocked.items.map((r) => [r.id, r.holds_up, r.parent])).toEqual([[3, 1, 'Feature one']]);
    expect(out.waiting_on_predecessors.items.map((r) => [r.id, r.open_predecessors.map((p) => p.id)])).toEqual([
      [4, [3]],
    ]);
    expect(out.external_dependencies.off).toMatch(/no dependency types/);
  });

  it('get_attention: one ranked row per item beside the rules, and only the rules when asked for some', async () => {
    const out = (await run('get_attention')) as { to_review: { count: number; items: object[] }; late_unknown: number };
    expect(out.to_review.count).toBe(1);
    expect(out.to_review.items).toEqual([
      expect.objectContaining({ id: 3, waiting_on_it: 1, days_late: 0, reasons: ['Blocked 0 days', 'No points'] }),
    ]);
    expect(out.late_unknown).toBe(3);
    expect(await run('get_attention', { rules: ['late'] })).not.toHaveProperty('to_review');
  });

  it('get_attention, get_blockers: only items of the team in scope, not a parent loaded for context', async () => {
    const [, ...below] = doc.snapshot.items.map((it) => ({ ...it, teams: ['Red'] }));
    const parent = workItem(1, { item_type: 'Feature', state: 'Blocked', state_category: 'in_progress' });
    const teams = [{ project: 'Demo', team: 'Red', iterations: [] }];
    const scoped = {
      ...doc,
      project: { ...doc.project, team: 'Red' },
      snapshot: { ...doc.snapshot, items: [parent, ...below], teams },
    };
    const ids = async (team: string): Promise<number[][]> => {
      const d = { ...scoped, project: { ...scoped.project, team } };
      const a = (await run('get_attention', {}, d)) as { to_review: { items: Array<{ id: number }> } };
      const b = (await run('get_blockers', {}, d)) as { blocked: { items: Array<{ id: number }> } };
      return [a.to_review.items, b.blocked.items].map((l) => l.map((r) => r.id).sort());
    };
    expect(await ids('Red')).toEqual([[3], [3]]);
    expect(await ids('')).toEqual([
      [1, 3],
      [1, 3],
    ]);
  });

  it('get_project_summary and get_rollup: every number covers only the items of the team in scope', async () => {
    const iterations = [{ path: 'P\\S1', name: 'S1', start: '2025-11-03T00:00:00Z', finish: '2025-11-14T00:00:00Z' }];
    const other = { state: 'Blocked', iteration: 'P\\S1', points: 8 };
    const closed = { state_category: 'completed' as const, closed: '2025-11-10T00:00:00Z', points: 1, teams: ['Red'] };
    const items = [
      workItem(1, { ...other, item_type: 'Feature' }),
      workItem(2, other),
      workItem(3, { ...other, parent: 2, points: 2, teams: ['Red'] }),
      workItem(4, { ...closed, parent: 1 }),
      workItem(5, other),
    ];
    const dependencies = [
      { predecessor: 2, successor: 5 },
      { predecessor: 4, successor: 3 },
    ];
    const teams = [{ project: 'Demo', team: 'Red', iterations }];
    const ask = async (team: string, unit: 'points' | 'count' = 'points', tool = 'get_project_summary') => {
      const snapshot = { ...doc.snapshot, items, iterations, teams, dependencies };
      return run(
        tool,
        {},
        { ...doc, project: { id: 'p1', name: 'Demo', team, team_units: { Red: unit } }, snapshot },
      );
    };
    expect(await ask('Red')).toMatchObject({
      items: 2,
      hierarchy: [{ count: 0 }, { count: 2, done: 1 }],
      cards: { count: 2, done: 1, points: 3, ready: 1 },
      blocked: 1,
      late: 1,
      dependencies: { card_links: 1 },
      forecast: { remaining: 2 },
    });
    expect(await ask('')).toMatchObject({
      items: 5,
      hierarchy: [{ count: 1 }, { count: 4 }],
      cards: { count: 4 },
      blocked: 4,
      late: 4,
      dependencies: { card_links: 2 },
      forecast: { remaining: 18 },
    });
    expect(await ask('Red', 'count')).toMatchObject({ items: 2, forecast: { unit: 'items', remaining: 1 } });
    expect(await ask('', 'count')).toMatchObject({ items: 5, forecast: { unit: 'items', remaining: 3 } });
    // Rows of other teams' parents stay; the feature is blocked itself, and only the ungrouped story 3 is Red's.
    const rollup = (await ask('Red', 'points', 'get_rollup')) as { groups: object[] };
    expect(rollup.groups).toMatchObject([
      { group: { id: 1 }, count: 1, done: 1, points: 1, blocked: 0, late: 0, itself_blocked: true },
      { group: 'Ungrouped', count: 1, points: 2, blocked: 1, late: 1 },
    ]);
  });

  it('export_table: the Table view as CSV, filtered, with the columns the view shows', async () => {
    const tool = TOOLS.find((t) => t.name === 'export_table');
    if (!tool) throw new Error('export_table');
    const all = (await runTool(tool, doc, {})) as { rows: number; csv: string };
    expect(tool.text?.(all)).toBe(all.csv);
    expect(all.csv.split('\r\n')).toEqual([
      'ID,Title,Type,Features,State,Iteration,Assignee,Points,Wave,Waits on',
      '2,t2,Story,Feature one,Closed,Unplanned,,,W1,',
      '3,t3,Story,Feature one,Blocked,Unplanned,,,W1,',
      '4,t4,Story,Feature one,New,Unplanned,,3,W2,#3',
      '',
    ]);
    const open = (await runTool(tool, doc, { status: 'open', bom: true })) as { rows: number; csv: string };
    expect(open.rows).toBe(2);
    expect(open.csv.startsWith('\uFEFFID,')).toBe(true);
    expect(open.csv).not.toContain('Closed');
  });
});

it('a task outside the levels holds a card back, is named, opens by id, and changes no number', async () => {
  const items = doc.snapshot.items.map((it) => (it.id === 3 ? { ...it, state_category: 'completed' as const } : it));
  const task = workItem(31, { parent: 3, item_type: 'Task', title: 'Wire it', points: 50, state: 'Blocked' });
  const plain = { ...doc, snapshot: { ...doc.snapshot, items, dependencies: [] } };
  const linked = {
    ...plain,
    snapshot: { ...plain.snapshot, items: [...items, task], dependencies: [{ predecessor: 31, successor: 4 }] },
  };
  const call = async (d: SnapshotDoc, name: string, args = {}) => {
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) throw new Error(name);
    return (await runTool(tool, d, args)) as Record<string, unknown>;
  };
  const named = { id: 31, title: 'Wire it', type: 'Task', state: 'Blocked' };
  expect(await call(linked, 'get_item', { id: 4 })).toMatchObject({
    ready: false,
    waiting_on: [{ ...named, in_done_card: { id: 3 } }],
  });
  expect(await call(linked, 'get_item', { id: 31 })).toMatchObject({
    ...named,
    card: { id: 3 },
    successors: [{ id: 4 }],
  });
  for (const name of ['get_rollup', 'get_attention', 'search_items'])
    expect(
      await call(linked, name, name === 'get_attention' ? { rules: ['stale', 'noEstimate', 'mismatch'] } : {}),
    ).toEqual(await call(plain, name, name === 'get_attention' ? { rules: ['stale', 'noEstimate', 'mismatch'] } : {}));
  const summary = await call(linked, 'get_project_summary');
  expect(summary).toMatchObject({ items: 4, blocked: 0, cards: { count: 3, points: 3 } });
});
