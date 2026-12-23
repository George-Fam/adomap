import { unitWhy } from '../../src/domain/pace/teamUnit';
import { widgetView } from '../../src/ext/widgets/model';
import { describe, expect, it, vi } from 'vitest';
import type { HistoryItem } from '../../src/api/generated/HistoryItem';
import type { HistoryRequest } from '../../src/api/generated/HistoryRequest';
import type { HistoryResult } from '../../src/api/generated/HistoryResult';
import type { Profile } from '../../src/api/generated/Profile';
import type { WorkItem } from '../../src/api/generated/WorkItem';
import { burndownDays, burndownPlan, burndownSeries, burndownTotal } from '../../src/domain/pace/burndown';
import { cumulativeFlowSeries, flowTotal, flowWip } from '../../src/domain/pace/cumulativeFlow';
import { criticalPath } from '../../src/domain/pace/criticalPath';
import { timeToFinish, timeToFinishSentence } from '../../src/domain/pace/cycleTime';
import { forecastFrom, forecastItem, forecastPlan } from '../../src/domain/pace/forecast';
import { perDayFlow } from '../../src/domain/pace/perDay';
import { scopeSentence, scopeSeries, scopeSums } from '../../src/domain/pace/scope';
import { sprintStart as startOf, usualFrom, usualPlan, usualSentence } from '../../src/domain/pace/usual';
import { countsIn, type PaceInput } from '../../src/domain/pace/input';
import { velocityData } from '../../src/domain/pace/velocity';
import { workItem } from '../../src/testing/workItem';
import type { SnapshotDoc } from './cli';
import { buildContext } from './context';
import { runTool, toolImages, TOOLS } from './tools';

// Fixtures are UTC instants; the zone rules are tested in src/domain/sprints.test.ts.
vi.stubEnv('TZ', 'UTC');

const profile = {
  name: 'Synthetic',
  levels: [
    { name: 'Features', types: ['Feature'] },
    { name: 'Stories', types: ['Story'] },
  ],
  types: [{ name: 'Story', states: [{ name: 'New' }, { name: 'Active' }, { name: 'Blocked' }, { name: 'Closed' }] }],
  hidden_types: [],
  hidden_states: [],
  blocked_states: ['Blocked'],
  dependency_types: [],
  fields: { points: 'Points', activated_date: 'Activated', closed_date: 'Closed' },
} as unknown as Profile;

const DAY = 86_400_000;
const sprintStart = (k: number): number => Date.parse('2026-01-05T00:00:00Z') + (k - 1) * 14 * DAY;
const iso = (ms: number): string => new Date(ms).toISOString();
const path = (k: number): string => `Demo\\Sprint ${k}`;

const items: WorkItem[] = [workItem(1, { item_type: 'Feature', title: 'Feature one' })];
for (let k = 1; k <= 4; k++) {
  [3, 5, 2].forEach((pts, i) => {
    items.push(
      workItem(k * 10 + i, {
        parent: 1,
        iteration: path(k),
        points: pts + k,
        state: 'Closed',
        state_category: 'completed',
        activated: iso(sprintStart(k) + DAY),
        closed: iso(sprintStart(k) + (3 + 2 * i + k) * DAY),
      }),
    );
  });
}
items.push(
  workItem(101, {
    parent: 1,
    iteration: path(5),
    points: 5,
    state: 'Active',
    state_category: 'in_progress',
    activated: iso(sprintStart(5) + DAY),
  }),
  workItem(102, { parent: 1, iteration: path(5), points: 3 }),
  workItem(103, { parent: 1, iteration: path(5), points: 8 }),
  workItem(104, { parent: 1, iteration: path(5), points: 2, state: 'Blocked', state_category: 'in_progress' }),
  workItem(201, { parent: 1, points: 13 }),
);
const dependencies = [
  { predecessor: 101, successor: 102 },
  { predecessor: 102, successor: 103 },
];

const doc: SnapshotDoc = {
  format: 1,
  app_version: '0.0.0',
  project: { id: 'p1', name: 'Demo', team: '' },
  profile,
  profile_source: 'pinned',
  overlay: { wiql_filter: '', area_path: '', hidden_types: [], hidden_states: [] },
  fetched_at: (sprintStart(5) + 3.5 * DAY) / 1000,
  refreshed: false,
  snapshot: {
    items,
    dependencies,
    iterations: [1, 2, 3, 4, 5].map((k) => ({
      path: path(k),
      name: `Sprint ${k}`,
      start: iso(sprintStart(k)),
      finish: iso(sprintStart(k) + 11 * DAY),
    })),
    warnings: [],
    calendar: { working_days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], days_off: [] },
    teams: [],
    outside_dependencies: [],
    default_team: null,
    forecast_teams: [],
  },
};

function history(req: HistoryRequest): Promise<HistoryResult> {
  const at = (it: WorkItem, t: number): HistoryItem => {
    const closed = it.closed !== null && Date.parse(it.closed) <= t;
    const active = it.activated !== null && Date.parse(it.activated) <= t;
    const [state, state_category] = closed
      ? (['Closed', 'completed'] as const)
      : it.state === 'Blocked'
        ? (['Blocked', 'in_progress'] as const)
        : active
          ? (['Active', 'in_progress'] as const)
          : (['New', 'proposed'] as const);
    return {
      id: it.id,
      title: it.title,
      item_type: it.item_type,
      state,
      state_category,
      points: it.points,
      iteration: it.iteration,
      parent: it.parent,
      blocked_flag: it.blocked_flag,
    };
  };
  const stories = items.filter((it) => it.item_type === 'Story');
  const inScope = (it: WorkItem): boolean => req.iteration === null || it.iteration.startsWith(req.iteration);
  return Promise.resolve({
    snapshots: req.instants.map((instant) => {
      const t = Date.parse(instant);
      const ids = new Set(stories.filter(inScope).map((it) => it.id));
      return {
        instant,
        past: true,
        items: stories.filter(inScope).map((it) => at(it, t)),
        predecessors: stories.filter((it) => !ids.has(it.id)).map((it) => at(it, t)),
        dependencies,
      };
    }),
    future: [],
    warnings: [],
  });
}

const run = async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(name);
  return (await runTool(tool, doc, args, { history })) as Record<string, unknown>;
};

function input(): PaceInput {
  const ctx = buildContext(doc);
  const sprint = ctx.model.columns.findIndex((c) => c.name === 'Sprint 5');
  return {
    model: ctx.model,
    profile,
    links: ctx.links,
    asOf: ctx.asOf,
    calendar: doc.snapshot.calendar,
    sprint,
    usePoints: true,
    visible: () => true,
  };
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error('missing in the synthetic data');
  return v;
}

describe('pace tools give the numbers of the shared domain functions', () => {
  it('get_sprint_burndown', async () => {
    const out = (await run('get_sprint_burndown', { days_mode: 'working' })) as {
      days_mode: string;
      days: Array<{ remaining?: number; blocked_or_waiting?: number; ideal: number; so_far?: boolean }>;
    };
    const i = input();
    const plan = burndownPlan(i);
    if ('note' in plan) throw new Error(plan.note);
    const days = burndownDays(i.calendar, plan.bounds, true);
    const points = burndownSeries(plan, (await history(plan.request)).snapshots, profile, countsIn(i), days);
    const start = burndownTotal(must(points[0]));
    expect(out.days_mode).toBe('working');
    expect(out.days.map((d) => d.remaining ?? null)).toEqual(
      points.map((p) => (p.remaining ? round1(burndownTotal(p)) : null)),
    );
    expect(out.days.map((d) => d.blocked_or_waiting ?? null)).toEqual(points.map((p) => p.remaining?.blocked ?? null));
    expect(out.days.map((d) => d.ideal)).toEqual(points.map((p) => round1(start * p.ideal)));
    expect(out.days.map((d) => d.so_far ?? false)).toEqual(points.map((p) => p.sofar));
    expect(start).toBe(18);
  });

  it('get_sprint_burndown: points completed and added per day', async () => {
    for (const mode of ['all', 'working'] as const) {
      const out = (await run('get_sprint_burndown', { days_mode: mode })) as {
        per_day: Array<{ completed?: number; added?: number; so_far?: boolean; reached?: false }>;
      };
      const i = input();
      const plan = burndownPlan(i);
      if ('note' in plan) throw new Error(plan.note);
      const days = burndownDays(i.calendar, plan.bounds, mode === 'working');
      const flow = perDayFlow(
        burndownSeries(plan, (await history(plan.request)).snapshots, profile, countsIn(i), days),
      );
      expect(out.per_day.map((d) => d.completed ?? null)).toEqual(flow.map((d) => d.completed));
      expect(out.per_day.map((d) => d.added ?? null)).toEqual(flow.map((d) => d.added));
      expect(out.per_day.map((d) => d.so_far ?? false)).toEqual(flow.map((d) => d.sofar));
      expect(flow.filter((d) => d.completed !== null).length).toBeGreaterThan(2);
    }
  });

  it('get_sprint_burndown: scope per day', async () => {
    for (const mode of ['all', 'working'] as const) {
      const out = (await run('get_sprint_burndown', { days_mode: mode })) as {
        scope: Array<{ total?: number; added?: number; removed?: number; reestimated?: number }>;
        summary: string;
      };
      const i = input();
      const plan = burndownPlan(i);
      if ('note' in plan) throw new Error(plan.note);
      const snaps = (await history(plan.request)).snapshots;
      const days = burndownDays(i.calendar, plan.bounds, mode === 'working');
      const scope = scopeSeries(plan, snaps, countsIn(i), burndownSeries(plan, snaps, profile, countsIn(i), days));
      expect(out.scope.map((d) => d.total ?? null)).toEqual(scope.map((p) => p.total));
      expect(out.scope.map((d) => [d.added, d.removed, d.reestimated])).toEqual(
        scope.map((p) => (p.total === null ? [undefined, undefined, undefined] : Object.values(scopeSums(p)))),
      );
      expect(out.summary).toContain(must(scopeSentence(scope)));
    }
  });

  it('get_sprint_burndown: the usual sprint', async () => {
    for (const mode of ['all', 'working'] as const) {
      const out = (await run('get_sprint_burndown', { days_mode: mode })) as {
        usual: {
          sprints: Array<{ sprint: string }>;
          days: Array<{ elapsed_pct: number; left_pct: { median: number; low: number; high: number } }>;
          status: { pace: string; line: string; tolerance_pct: number };
        };
        summary: string;
      };
      const i = input();
      const plan = burndownPlan(i);
      if ('note' in plan) throw new Error(plan.note);
      const days = burndownDays(i.calendar, plan.bounds, mode === 'working');
      const snaps = (await history(plan.request)).snapshots;
      const points = burndownSeries(plan, snaps, profile, countsIn(i), days);
      const sources = usualPlan(i);
      const past = await Promise.all(sources.map(async (s) => (await history(s.plan.request)).snapshots));
      const usual = usualFrom(i, sources, past, points, days.only, startOf(plan, snaps, i.profile, countsIn(i)));
      if ('note' in usual) throw new Error(usual.note);
      expect(out.usual.sprints.map((s) => s.sprint)).toEqual(['Sprint 1', 'Sprint 2', 'Sprint 3', 'Sprint 4']);
      expect(out.usual.days.map((d) => d.elapsed_pct)).toEqual(usual.band.map((b) => round1(b.f * 100)));
      expect(out.usual.days.map((d) => d.left_pct)).toEqual(
        usual.band.map((b) => ({
          median: round1(b.median * 100),
          low: round1(b.low * 100),
          high: round1(b.high * 100),
        })),
      );
      const status = must(usual.status);
      expect(out.usual.status.pace).toBe(status.pace);
      expect(out.usual.status.tolerance_pct).toBe(10);
      expect(out.usual.status.line).toBe(usualSentence(status));
      expect(out.summary).toContain(usualSentence(status));
    }
  });

  it('get_cumulative_flow', async () => {
    const out = (await run('get_cumulative_flow', { days_mode: 'working' })) as {
      days_mode: string;
      days: Array<{
        completed?: number;
        resolved?: number;
        in_progress?: number;
        not_started?: number;
        total?: number;
        work_in_progress?: number;
        so_far?: boolean;
      }>;
      summary: string;
    };
    const i = input();
    const plan = burndownPlan(i);
    if ('note' in plan) throw new Error(plan.note);
    const days = burndownDays(i.calendar, plan.bounds, true);
    const snaps = (await history(plan.request)).snapshots;
    const points = cumulativeFlowSeries(plan, snaps, countsIn(i), days);
    expect(out.days_mode).toBe('working');
    expect(out.days).toHaveLength(points.length);
    expect(out.days.map((d) => d.completed ?? null)).toEqual(points.map((p) => p.flow?.completed ?? null));
    expect(out.days.map((d) => d.in_progress ?? null)).toEqual(points.map((p) => p.flow?.in_progress ?? null));
    expect(out.days.map((d) => d.not_started ?? null)).toEqual(points.map((p) => p.flow?.proposed ?? null));
    expect(out.days.map((d) => d.total ?? null)).toEqual(points.map((p) => (p.flow ? flowTotal(p.flow) : null)));
    expect(out.days.map((d) => d.work_in_progress ?? null)).toEqual(
      points.map((p) => (p.flow ? flowWip(p.flow) : null)),
    );
    expect(out.days.map((d) => d.so_far ?? false)).toEqual(points.map((p) => p.sofar));
    expect(out.summary).toMatch(/Work in progress/);
  });

  it('get_velocity', async () => {
    const out = (await run('get_velocity')) as {
      sprints: Array<{ sprint: string; done: number }>;
      running: { done_so_far: number };
      average_last_3: { value: number; sprints: number };
    };
    const v = velocityData(input());
    const finished = v.entries.filter((e) => !e.running);
    expect(out.sprints).toEqual(finished.map((e) => ({ sprint: e.name, done: e.value })));
    const average = must(v.average);
    expect(out.average_last_3).toEqual({ value: round1(average.value), sprints: average.n });
    expect(out.running.done_so_far).toBe(must(v.entries.find((e) => e.running)).value);
    expect(finished.map((e) => e.value)).toEqual([13, 16, 19, 22]);
  });

  it('get_forecast', async () => {
    const out = (await run('get_forecast')) as {
      remaining: Array<{ remaining: number }>;
      runs: number;
      seed: number;
      done_50: { after_sprints: number; sprint: string };
      done_85: { after_sprints: number };
    };
    const i = input();
    const plan = forecastPlan(i);
    const d = forecastFrom(
      i,
      plan,
      await history({ instants: plan.boundaries.map((b) => b.instant), iteration: null }),
    );
    if ('note' in d) throw new Error(d.note);
    expect(out.remaining.map((r) => r.remaining)).toEqual(d.points.map((p) => p.remaining));
    const sim = must(d.sim);
    expect(out.done_50.after_sprints).toBe(sim.done50);
    expect(out.done_50.sprint).toBe(must(d.future[must(sim.done50) - 1]).name);
    expect(out.done_85.after_sprints).toBe(sim.done85);
    expect([out.runs, out.seed]).toEqual([2000, 98]);
  });

  it('get_forecast with an item forecasts that item, with the numbers of forecastItem', async () => {
    const out = (await run('get_forecast', { item: 1 })) as {
      item: number;
      item_label: string;
      notes: string[];
      remaining: Array<{ remaining: number }>;
      left: number;
      done_50: { after_sprints: number; sprint: string; ends: string };
      done_85: { after_sprints: number };
      summary: string;
    };
    const i = input();
    const plan = forecastPlan(i);
    const h = await history({ instants: plan.boundaries.map((b) => b.instant), iteration: null });
    const scope = { id: 1, label: 'Feature #1 Feature one', state: 'New', category: 'proposed' as const };
    const d = forecastItem(i, plan, h, scope);
    if ('note' in d) throw new Error(d.note);
    const sim = must(d.sim);
    expect(out.item).toBe(1);
    expect(out.item_label).toBe(scope.label);
    expect(out.remaining.map((r) => r.remaining)).toEqual(d.points.map((p) => p.remaining));
    expect(out.left).toBe(d.points.at(-1)?.remaining);
    expect(out.done_50.after_sprints).toBe(sim.done50);
    expect(out.done_85.after_sprints).toBe(sim.done85);
    expect(out.done_50.sprint).toBe(must(d.future[must(sim.done50) - 1]).name);
    expect(out.notes).toEqual(d.notes);
    expect(out.summary).toMatch(/^Feature #1 Feature one: .* pts left\. .*50% likely done by /);
    const whole = (await run('get_forecast')) as { left: number };
    expect(out.left).toBe(whole.left);
  });

  it('get_forecast with an unknown item is a ToolError', async () => {
    await expect(run('get_forecast', { item: 9999 })).rejects.toThrow(/Work item 9999 is not in the data/);
  });

  it('get_cycle_time', async () => {
    const out = (await run('get_cycle_time')) as {
      unit: string;
      cycle_time: {
        count: number;
        percentile_days: number;
        median_days: number;
        items: Array<{ id: number; days: number }>;
      };
      trend: object | null;
      outliers: { items: Array<{ id: number; days: number }> };
      summary: string;
    };
    const t = timeToFinish(input());
    expect(out.unit).toBe('working days');
    expect(out.cycle_time.count).toBe(t.finished.length);
    expect([out.cycle_time.percentile_days, out.cycle_time.median_days]).toEqual([t.p, t.median]);
    const byId = new Map(t.finished.map((f) => [f.item.id, f.days]));
    for (const it of out.cycle_time.items) expect(it.days).toBe(byId.get(it.id));
    expect(out.trend).toBeNull();
    expect(out.outliers.items.map((o) => o.id)).toEqual(t.outliers.map((f) => f.item.id));
    expect(out.summary).toContain(timeToFinishSentence(t, 'working day'));
  });

  it('get_critical_path', async () => {
    const out = (await run('get_critical_path')) as {
      chain: Array<{ id: number; estimate_days: number }>;
      estimate: number;
      days_left: number;
      verdict: string;
    };
    const cp = criticalPath(input());
    if ('note' in cp) throw new Error(cp.note);
    expect(out.chain.map((c) => c.id)).toEqual([101, 102, 103]);
    expect(out.chain.map((c) => c.estimate_days)).toEqual(cp.estimate);
    expect([out.estimate, out.days_left, out.verdict]).toEqual([cp.total, cp.left, cp.verdict]);
  });
});

it('takes the unit the app and the widget take: counted for a team without points, by hand when chosen', async () => {
  const bare: SnapshotDoc = {
    ...doc,
    snapshot: {
      ...doc.snapshot,
      items: doc.snapshot.items.map((it, i) => ({ ...it, points: i % 3 === 0 ? it.points : null })),
    },
  };
  const chosen: SnapshotDoc = { ...bare, project: { ...doc.project, team_units: { '': 'points' } } };
  for (const [d, unit, noun] of [
    [doc, 'points', 'points'],
    [bare, 'count', 'items'],
    [chosen, 'points', 'points'],
  ] as const) {
    const view = widgetView(d.snapshot, d.profile, d.fetched_at, true, d.project.team_units);
    expect(view.unit).toBe(unit);
    for (const name of ['get_velocity', 'get_forecast', 'get_sprint_burndown', 'get_cumulative_flow']) {
      const out = (await runTool(must(TOOLS.find((t) => t.name === name)), d, {}, { history })) as Record<
        string,
        unknown
      >;
      expect([name, out.unit, out.unit_reason]).toEqual([name, noun, unitWhy(must(view.ctx.units))]);
    }
  }
});

describe('get_forecast for teams with different units', () => {
  const forecastOf = async (blueOpen: number | null, units = {}, openPoints = true) => {
    const iterations = doc.snapshot.iterations;
    const blue = [
      workItem(301, { points: 3, iteration: path(4), state: 'Closed', state_category: 'completed' }),
      workItem(302, { points: blueOpen }),
    ];
    const d: SnapshotDoc = {
      ...doc,
      project: { ...doc.project, team_units: units },
      snapshot: {
        ...doc.snapshot,
        items: [...items, ...blue],
        default_team: 'Red',
        forecast_teams: [
          { team: 'Red', iterations, members: null },
          { team: 'Blue', iterations: iterations.slice(2), members: [301, 302] },
        ],
      },
    };
    const now = async (req: HistoryRequest): Promise<HistoryResult> => {
      const h = await history(req);
      const more = blue.map((it) => ({ ...it, blocked_flag: false }));
      const strip = (it: HistoryItem): HistoryItem =>
        openPoints || it.state_category === 'completed' ? it : { ...it, points: null };
      return { ...h, snapshots: h.snapshots.map((s) => ({ ...s, items: [...s.items, ...more].map(strip) })) };
    };
    const tool = must(TOOLS.find((t) => t.name === 'get_forecast'));
    return (await runTool(tool, d, {}, { history: now })) as Record<string, unknown>;
  };

  it('gives each team the unit its forecast used, with the reason only when that is its own unit', async () => {
    const teams = async (blueOpen: number | null, openPoints = true) =>
      ((await forecastOf(blueOpen, {}, openPoints)).teams as Array<Record<string, unknown>>).filter(
        (t) => t.team === 'Red',
      );
    for (const blue of [2, null])
      expect(await teams(blue)).toEqual([expect.objectContaining({ unit: 'points', unit_reason: expect.any(String) })]);
    expect((await forecastOf(null)).notes).toContainEqual(expect.stringMatching(/1 item without points counts as/));
    const [red] = await teams(null, false);
    expect(red).toMatchObject({ team: 'Red', unit: 'items' });
    expect(red).not.toHaveProperty('unit_reason');
  });

  it('gives the number of open items without points that the dates leave out', async () => {
    expect((await forecastOf(2)).left_out_items).toBe(0);
    const bare = {
      ...doc,
      snapshot: { ...doc.snapshot, items: [...items, workItem(401, { parent: 1 }), workItem(402, { parent: 1 })] },
    };
    const now = async (req: HistoryRequest): Promise<HistoryResult> => {
      const h = await history(req);
      const more = bare.snapshot.items.slice(-2).map((it) => ({ ...it, blocked_flag: false }));
      return { ...h, snapshots: h.snapshots.map((s) => ({ ...s, items: [...s.items, ...more] })) };
    };
    const ask = async (name: string, args = {}) =>
      (await runTool(must(TOOLS.find((t) => t.name === name)), bare, args, { history: now })) as Record<
        string,
        unknown
      >;
    expect(await ask('get_forecast')).toMatchObject({ unit: 'points', left_out_items: 2 });
    expect(await ask('get_forecast', { item: 1 })).toMatchObject({ left_out_items: 2 });
    expect((await ask('get_project_summary')).forecast).toMatchObject({ unit: 'pts', left_out_items: 2 });
    expect((await ask('get_rollup')).groups).toMatchObject([{ forecast: { left_out_items: 2 } }]);
  });

  it('counts a story with tasks the same in get_forecast, get_rollup and get_project_summary', async () => {
    const points = (own: number | null, tasks: Array<number | null>): SnapshotDoc => {
      const kept = items.filter((it) => it.state_category === 'completed' || it.item_type === 'Feature');
      const extra = [
        workItem(501, { parent: 1, points: own }),
        workItem(502, { parent: 1, points: 1 }),
        ...tasks.map((p, k) => workItem(503 + k, { item_type: 'Task', parent: 501, points: p })),
      ];
      const levels = [...profile.levels, { name: 'Tasks', types: ['Task'] }];
      const snapshot = { ...doc.snapshot, items: [...kept, ...extra], dependencies: [] };
      return { ...doc, profile: { ...profile, levels }, snapshot };
    };
    for (const [own, tasks, remaining, left_out_items] of [
      [5, [null, null], 6, 0],
      [null, [2, 1], 1, 1],
      [5, [2, 1], 6, 0],
      [null, [null, null], 1, 1],
    ] as const) {
      const d = points(own, [...tasks]);
      const now = (req: HistoryRequest): Promise<HistoryResult> =>
        Promise.resolve({
          snapshots: req.instants.map((instant) => ({
            instant,
            past: true,
            items: d.snapshot.items.map((it) => ({ ...it, blocked_flag: false })),
            predecessors: [],
            dependencies: [],
          })),
          future: [],
          warnings: [],
        });
      const ask = async (name: string) =>
        (await runTool(must(TOOLS.find((t) => t.name === name)), d, {}, { history: now })) as Record<string, unknown>;
      expect(await ask('get_forecast')).toMatchObject({ unit: 'points', left: remaining, left_out_items });
      const estimate = { unit: 'pts', remaining, left_out_items };
      expect((await ask('get_rollup')).groups).toMatchObject([{ forecast: estimate }]);
      expect((await ask('get_project_summary')).forecast).toMatchObject(estimate);
    }
  });

  it('gives each team a unit without a points field, and when the default team has no cards', async () => {
    const none = { ...profile, fields: { ...profile.fields, points: null } };
    const teams = async (o: Partial<SnapshotDoc>, members: number[]) => {
      const iterations = doc.snapshot.iterations;
      const snapshot = {
        ...doc.snapshot,
        default_team: 'Red',
        forecast_teams: [
          { team: 'Red', iterations, members: null },
          { team: 'Blue', iterations, members },
        ],
      };
      const tool = must(TOOLS.find((t) => t.name === 'get_forecast'));
      const out = (await runTool(tool, { ...doc, snapshot, ...o }, {}, { history })) as Record<string, unknown>;
      return out.teams as Array<Record<string, unknown>>;
    };
    const stories = items.filter((it) => it.item_type === 'Story').map((it) => it.id);
    for (const list of [await teams({ profile: none }, []), await teams({}, stories)]) {
      expect(list.length).toBeGreaterThan(0);
      for (const t of list) expect(t).toMatchObject({ unit: expect.any(String), unit_reason: expect.any(String) });
    }
  });

  it("names the unit of velocities, which is the default team's own", async () => {
    const own = await forecastOf(2);
    expect([own.unit, own.velocities_unit]).toEqual(['points', 'points']);
    expect((own.velocities as Array<{ done: number }>).map((v) => v.done)).toEqual([13, 16, 19, 25]);
    const mixed = await forecastOf(2, { Blue: 'count' });
    expect([mixed.unit, mixed.velocities_unit]).toEqual(['items', 'points']);
    const count = await forecastOf(2, { Red: 'count', Blue: 'count' });
    expect([count.unit, count.velocities_unit]).toEqual(['items', 'items']);
  });
});

function pngSize(data: Buffer): { width: number; height: number } {
  expect(data.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}

describe('pace tools draw their charts as PNG images', () => {
  const charts: Record<string, number> = {
    get_sprint_burndown: 1,
    get_cumulative_flow: 1,
    get_velocity: 1,
    get_forecast: 1,
    get_cycle_time: 1,
    get_critical_path: 1,
  };
  for (const [name, count] of Object.entries(charts)) {
    it(name, async () => {
      const tool = must(TOOLS.find((t) => t.name === name));
      for (const theme of ['light', 'dark']) {
        const images = await toolImages(tool, doc, { image: true, theme, width: 640 }, { history });
        expect(images).toHaveLength(count);
        for (const img of images) {
          expect(img.mimeType).toBe('image/png');
          const size = pngSize(Buffer.from(img.data, 'base64'));
          expect(size.width).toBe(640);
          expect(size.height).toBeGreaterThan(name === 'get_cycle_time' ? 90 : 200);
        }
      }
    });
  }

  it('the forecast image of an item is titled for the item', async () => {
    const tool = must(TOOLS.find((t) => t.name === 'get_forecast'));
    const images = await toolImages(tool, doc, { image: true, item: 1, width: 640 }, { history });
    expect(images).toHaveLength(1);
    expect(pngSize(Buffer.from(must(images[0]).data, 'base64')).width).toBe(640);
    expect(tool.charts?.(buildContext(doc), { item: 1 }).charts[0]?.title).toBe('Forecast: Feature #1 Feature one');
    await expect(toolImages(tool, doc, { image: true, item: 9999 }, { history })).rejects.toThrow(/9999/);
  });

  it('the burndown image draws the overlays asked for, none by default', async () => {
    const tool = must(TOOLS.find((t) => t.name === 'get_sprint_burndown'));
    const height = async (overlays?: string[]): Promise<number> => {
      const [img] = await toolImages(tool, doc, { image: true, width: 640, overlays }, { history });
      return pngSize(Buffer.from(must(img).data, 'base64')).height;
    };
    const plain = await height();
    expect(await height([])).toBe(plain);
    // Each overlay drawn adds to the legend, and the per-day panel adds its own height.
    const lines = await height(['usual', 'scope']);
    expect(lines).toBeGreaterThan(plain);
    expect(await height(['usual', 'scope', 'per_day'])).toBeGreaterThan(lines + 60);
    await expect(height(['nothing'])).rejects.toThrow(/overlays/);
  });

  it('without image, or for another tool, draws nothing; clamps the width', async () => {
    const tool = must(TOOLS.find((t) => t.name === 'get_velocity'));
    expect(await toolImages(tool, doc, {}, { history })).toEqual([]);
    const review = must(TOOLS.find((t) => t.name === 'get_sprint_review'));
    expect(await toolImages(review, doc, { image: true }, { history })).toEqual([]);
    const [wide] = await toolImages(tool, doc, { image: true, width: 5000 }, { history });
    expect(pngSize(Buffer.from(must(wide).data, 'base64')).width).toBe(1600);
  });
});
