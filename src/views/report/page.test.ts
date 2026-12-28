import { SSRProvider } from '@fluentui/react-components';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { dayText, partsOf } from '../../domain/dates';
import { forecastEnd, lastDay } from '../../domain/pace/forecast';
import { prng } from '../../domain/pace/monteCarlo';
import { localDayStart } from '../../domain/sprints';
import { hasLanes, listedTeam, primaryOnly } from '../../domain/teams';
import { isDone, matchesFilters, noFilters, type Filters } from '../../domain/workspace';
import { after, historyOf, snapshot, sprints } from '../../testing/paceProject';
import { REPORT_PROFILE } from '../../testing/reportProject';
import { workItem } from '../../testing/workItem';
import { mapOptionsFor, viewContext } from '../context';
import type { ContentViewProps, ViewContext } from '../contract';
import { OverviewView } from '../overview';
import { forecastNow } from '../overview/forecastLines';
import { RoadmapView } from '../roadmap';
import { setHostFiles } from '../shared/exportActions';
import { loadForecast } from '../sprint/pace/forecast';
import { TableView } from '../table';
import { buildReport, type Report } from './data';

// The Table asks for the window to decide on its export button, unless the host saves files.
setHostFiles({ saveTextFile: () => Promise.resolve(null) });

const FEATURES = ['none', 'no points field', 'no sprints', 'empty', 'team', 'lanes', 'points on features'] as const;
type Kind = (typeof FEATURES)[number];

interface Case {
  s: Snapshot;
  profile: Profile;
  whole: boolean;
  filters: Filters;
  cardLevel: number;
  asOf: string;
}

function project(seed: number, kind: Kind): Case {
  const rand = prng(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)] as T;
  const teams = kind === 'team' ? ['Alpha'] : kind === 'lanes' ? ['Alpha', 'Beta'] : [];
  const items: WorkItem[] = [];
  const states = [
    { state: 'New', state_category: 'proposed' as const },
    { state: 'Active', state_category: 'in_progress' as const },
    { state: 'Blocked', state_category: 'in_progress' as const },
    { state: 'Closed', state_category: 'completed' as const },
    { state: 'Cut', state_category: 'removed' as const },
  ];
  const add = (o: Partial<WorkItem>): number => {
    const id = items.length + 1;
    const done = o.state_category === 'completed';
    items.push(
      workItem(id, {
        title: `t${id}`,
        priority: pick([1, 2, 3, null]),
        rank: pick([null, Math.floor(rand() * 100)]),
        assignee: pick(['Quillon Vexley', null]),
        target: pick([null, null, after(2), after(6)]),
        changed: pick([after(1), after(3)]),
        state_changed: pick([after(1), null]),
        closed: done ? after(pick([1, 2, 3])) : null,
        teams: teams.length > 0 ? pick([teams, teams.slice(0, 1), teams.slice(-1), ['Gamma']]) : [],
        ...o,
      }),
    );
    return id;
  };
  if (kind !== 'empty') {
    for (let f = 0; f < 3 + Math.floor(rand() * 4); f++) {
      const points = kind === 'points on features' ? pick([5, 8, null]) : null;
      const parent = add({
        item_type: 'Feature',
        ...pick(states.slice(0, 4)),
        points,
        iteration: pick(['P', 'P\\S5']),
      });
      for (let n = 0; n < Math.floor(rand() * 14); n++) {
        const k = 1 + Math.floor(rand() * 8);
        const state = k < 5 ? pick([states[3], states[3], ...states]) : pick(states);
        add({
          item_type: pick(['Story', 'Story', 'Story', 'Dependency']),
          parent: pick([parent, parent, null]),
          iteration: pick([`P\\S${k}`, `P\\S${k}`, 'P', 'P\\Later']),
          points: kind === 'points on features' ? null : pick([1, 2, 3, null]),
          ...state,
        });
      }
    }
  }
  const id = (): number => 1 + Math.floor(rand() * Math.max(1, items.length));
  const dependencies = Array.from({ length: items.length > 1 ? 5 : 0 }, () => ({ predecessor: id(), successor: id() }));
  const all = [...sprints('S', 8), { path: 'P\\Later', name: 'Later', start: null, finish: null }];
  return {
    s: snapshot(items, {
      dependencies: dependencies.filter((d) => d.predecessor !== d.successor),
      iterations: kind === 'no sprints' ? [] : all,
      teams: teams.map((team) => ({ project: 'P', team, iterations: all })),
    }),
    profile:
      kind === 'no points field'
        ? { ...REPORT_PROFILE, fields: { ...REPORT_PROFILE.fields, points: null } }
        : REPORT_PROFILE,
    whole: teams.length === 0,
    filters: {
      query: pick(['', '', '1']),
      status: pick(['all', 'all', 'open', 'done'] as const),
      readyOnly: pick([false, false, true]),
      priority: pick([null, null, 1]),
    },
    cardLevel: pick([0, 1, 1]),
    asOf: after(4),
  };
}

// As the workspace builds it: with lanes, the lists keep the main team and the links come from all loaded teams.
function contextOf({ s, profile, whole, cardLevel, asOf }: Case): ViewContext {
  const make = (of: Snapshot): ViewContext => {
    const levels = { groupLevel: 0, cardLevel };
    return viewContext(of, profile, Date.parse(asOf) / 1000, mapOptionsFor(of, profile, levels), whole);
  };
  const ctx = { ...make(primaryOnly(s, profile, whole)), projectName: 'Demo' };
  return hasLanes(s, whole) ? { ...ctx, openItemLinks: make(s).openItemLinks } : ctx;
}

const count = (html: string, text: RegExp): number => [...html.matchAll(text)].length;

function onPage(ctx: ViewContext, c: Case) {
  const props: ContentViewProps = {
    ctx,
    actions: {} as ContentViewProps['actions'],
    visible: (id) => {
      const it = ctx.byId.get(id);
      return it !== undefined && matchesFilters(it, c.filters, ctx.ready.has(id));
    },
    selected: { id: null },
  };
  const draw = <P extends object>(view: ComponentType<P>, more: object = {}): string =>
    renderToStaticMarkup(createElement(SSRProvider, null, createElement(view, { ...props, ...more } as unknown as P)));
  const overview = draw(OverviewView, {
    team: listedTeam(c.s, c.whole),
    open: () => undefined,
    workingOnly: false,
    subject: '',
  });
  const card = (key: string): string => overview.split(`data-card="${key}"`)[1]?.split('data-card=')[0] ?? '';
  const figure = (key: string): string =>
    /class="[^"]*ov-figure[^"]*">([^<]*)</.exec(card(key))?.[1] ??
    (card(key).includes('>Needs the ') ? 'Not known' : '0');
  const roadmap = draw(RoadmapView, { state: { collapsed: new Set() }, status: c.filters.status });
  const rows = [
    ...roadmap.matchAll(
      /<div class="rm-row rm-card" data-id="(\d+)"( hidden="")?>(.*?)(?=<div class="rm-row rm-card"|<div class="rm-dep-wrap")/gs,
    ),
  ];
  return {
    held: figure('held'),
    late: figure('late'),
    done: /(\d+ of \d+) \w+ done/.exec(card('done'))?.[1] ?? '0 of 0',
    table: /role="status">(\d+)(?: of \d+)? cards?:/.exec(draw(TableView))?.[1] ?? '0',
    // With the Done filter the board shows done cards, which a report of open cards never lists.
    roadmap: rows
      .filter((r) => r[2] === undefined && !isDone(ctx.byId.get(Number(r[1])) as WorkItem))
      .map((r) => ({
        title: ctx.byId.get(Number(r[1]))?.title,
        bar: count(r[3] ?? '', /class="rm-bar"/g) > 0,
        pct: /class="rm-pct">(\d+)%/.exec(r[3] ?? '')?.[1],
        blocked: /aria-label="Blocked".*?<\/svg>(\d+)</s.exec(r[3] ?? '')?.[1] ?? '0',
        unplanned: /class="rm-hatch".*?>(\d+)</s.exec(r[3] ?? '')?.[1] ?? '0',
      })),
  };
}

async function reportOf(ctx: ViewContext, c: Case): Promise<Report> {
  return buildReport({
    ctx,
    team: listedTeam(c.s, c.whole) ?? (c.whole ? null : 'Alpha'),
    fetchedAt: Date.parse(c.asOf) / 1000,
    filters: c.filters,
    workingOnly: false,
    snoozes: {},
    now: c.asOf,
    // As the server answers: a team's history has the items of its own areas only.
    history: ({ instants }) =>
      Promise.resolve(historyOf({ ...c.s, items: [...ctx.byId.values()].filter(ctx.isOwn) }, instants)),
  });
}

const dated = (ms: number): string => dayText(partsOf(new Date(ms)));

describe('the report against the rendered page', () => {
  it.each(FEATURES)('shows the same numbers: %s', async (kind) => {
    let listed = 0;
    for (let seed = 1; seed <= 25; seed++) {
      const c = project(seed, kind);
      const ctx = contextOf(c);
      const page = onPage(ctx, c);
      const { data, pace, counted } = await reportOf(ctx, c);
      const at = `${kind}, seed ${seed}`;
      expect(
        data.figures.slice(1, 4).map((f) => f.value),
        at,
      ).toEqual([page.held, page.late, page.done]);

      const open = [...ctx.byId.values()].filter((it) => !isDone(it)).map((it) => it.id);
      if (c.filters.status === 'open') expect(String(data.items.rows.length), at).toBe(page.table);
      else if (c.filters.status === 'done') expect(data.items.rows, at).toEqual([]);
      else {
        const both = onPage(ctx, { ...c, filters: { ...c.filters, status: 'open' } });
        expect(String(data.items.rows.length), at).toBe(both.table);
      }
      expect(
        data.items.rows.every((r) => open.includes(r.id)),
        at,
      ).toBe(true);
      listed += data.items.rows.length;

      const bars = (data.roadmap?.rows ?? []).flatMap((r) =>
        r.kind === 'group'
          ? []
          : {
              title: r.title,
              bar: r.span !== null,
              pct: r.span ? String(Math.round(r.pct * 100)) : undefined,
              blocked: r.span ? String(r.blocked) : '0',
              unplanned: String(r.unplanned),
            },
      );
      if (data.roadmap) expect(bars, at).toEqual(page.roadmap);
      else
        expect(
          page.roadmap.some((r) => r.bar),
          at,
        ).toBe(false);

      const { outcome } = forecastNow(ctx);
      const date = data.figures[4]?.value;
      if (pace === null) expect(date, at).toBe('Not known');
      else if (outcome.kind === 'date') expect(date, at).toBe(dated(localDayStart(outcome.day) ?? 0));
      else expect(date, at).toBe({ beyond: 'Later', done: 'Done', none: 'Not known' }[outcome.kind]);
      const chart = counted && (await loadForecast(counted));
      if (chart && 'd' in chart && chart.d.sim?.done85)
        expect(data.figures[5]?.value, at).toBe(dated(lastDay(forecastEnd(chart.d, chart.d.sim.done85))));
    }
    if (kind !== 'empty') expect(listed).toBeGreaterThan(30);
  });

  it('counts what no filter hides when there is none', async () => {
    const c = { ...project(3, 'none'), filters: noFilters };
    const ctx = contextOf(c);
    const { data } = await reportOf(ctx, c);
    expect(data.items.note).not.toContain('Filters');
  });
});
