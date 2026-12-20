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

const run = async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(name);
  return (await runTool(tool, doc, args)) as Record<string, unknown>;
};

describe('tools on a synthetic snapshot', () => {
  it('get_waves: open cards by wave, and the ready ones', async () => {
    const out = await run('get_waves');
    expect(out.project).toEqual({ id: 'p1', name: 'Demo' });
    expect(out.waves).toEqual([
      { wave: 2, open: 1, items: [{ id: 3, title: 't3', type: 'Story', state: 'Blocked' }], more: 0 },
      { wave: 3, open: 1, items: [{ id: 4, title: 't4', type: 'Story', state: 'New', points: 3 }], more: 0 },
    ]);
    expect(out.ready).toEqual([{ id: 3, title: 't3', type: 'Story', state: 'Blocked' }]);
  });

  it('get_waves: with links that join no two cards, every open card is in wave 1 and ready', async () => {
    const tool = TOOLS.find((t) => t.name === 'get_waves');
    if (!tool) throw new Error('get_waves');
    // The feature (a group, not a card) before a story: no card-to-card edge is left.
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

  it('export_table: the Table view as CSV, filtered, with the columns the view shows', async () => {
    const tool = TOOLS.find((t) => t.name === 'export_table');
    if (!tool) throw new Error('export_table');
    const all = (await runTool(tool, doc, {})) as { rows: number; csv: string };
    expect(tool.text?.(all)).toBe(all.csv);
    expect(all.csv.split('\r\n')).toEqual([
      'ID,Title,Type,Features,State,Iteration,Assignee,Points,Wave,Waits on',
      '2,t2,Story,Feature one,Closed,Unplanned,,,W1,',
      '3,t3,Story,Feature one,Blocked,Unplanned,,,W2,#2',
      '4,t4,Story,Feature one,New,Unplanned,,3,W3,#3',
      '',
    ]);
    const open = (await runTool(tool, doc, { status: 'open', bom: true })) as { rows: number; csv: string };
    expect(open.rows).toBe(2);
    expect(open.csv.startsWith('\uFEFFID,')).toBe(true);
    expect(open.csv).not.toContain('Closed');
  });
});
