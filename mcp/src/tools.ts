// The MCP tools: compact, read-only answers computed by the page's own models (src/domain/,
// src/views/*/model.ts). Each tool reads one `adomap-cli snapshot` and returns plain JSON; the pace
// tools also read the history (`adomap-cli history`) the Pace panel's charts read.
import type { HistoryRequest } from '../../src/api/generated/HistoryRequest';
import type { HistoryResult } from '../../src/api/generated/HistoryResult';
import type { Profile } from '../../src/api/generated/Profile';
import type { WorkItem } from '../../src/api/generated/WorkItem';
import { visibleLevels, type MapColumn, type MapOptions } from '../../src/domain/mapModel';
import { cumulativeFlowSeries, flowTotal, flowWip } from '../../src/domain/pace/cumulativeFlow';
import { burndownDays, burndownPlan, burndownSeries, burndownTotal } from '../../src/domain/pace/burndown';
import { criticalPath } from '../../src/domain/pace/criticalPath';
import { busiestDay, perDayFlow } from '../../src/domain/pace/perDay';
import { scopeSentence, scopeSeries, scopeSums, type ScopeCard } from '../../src/domain/pace/scope';
import {
  USUAL_TOLERANCE,
  sprintStart,
  usualFrom,
  usualPlan,
  usualSentence,
  type Usual,
} from '../../src/domain/pace/usual';
import {
  CYCLE_PERCENT,
  CYCLE_WINDOW,
  MIN_FINISHED,
  OUTLIER_FACTOR,
  TREND_TOLERANCE,
  cycleUnit,
  missingFields,
  timeToFinish,
  timeToFinishSentence,
  type FinishedItem,
} from '../../src/domain/pace/cycleTime';
import { toCsv, tableToCsvTable } from '../../src/domain/export/csv';
import { tableColumns, tableRows } from '../../src/domain/tableModel';
import { sortRows } from '../../src/views/table/rows';
import { plural } from '../../src/domain/pace/stats';
import {
  forecastEnd,
  forecastFrom,
  forecastItem,
  forecastNow,
  forecastPlan,
  forecastPrecheck,
  forecastSentence,
  lastDay,
  teamSeed,
  type ItemScope,
  type TeamForecast,
} from '../../src/domain/pace/forecast';
import { countsIn, type PaceInput } from '../../src/domain/pace/input';
import { forecastTeams, snapshotTeam } from '../../src/domain/pace/teamPace';
import { pointedInput, pointsLevel } from '../../src/domain/pace/points';
import { allTeamsVelocity, teamVelocities, velocityData, VELOCITY_SPRINTS } from '../../src/domain/pace/velocity';
import { currentIndex, isFinished } from '../../src/domain/sprints';
import {
  chain,
  daysSince,
  isBlocked,
  isDone,
  isLate,
  matchesFilters,
  noFilters,
  tally,
  tellsBlocked,
} from '../../src/domain/workspace';
import { runRules, type RuleKey } from '../../src/views/attention/model';
import { ageOf, blockedRows, dependencyRows, summary as blockerSummary } from '../../src/views/blockers/model';
import {
  columnLookup,
  descendantsOf,
  forecast,
  summarize,
  teamsForecast,
  type Forecast,
  type Summary,
} from '../../src/views/rollup/model';
import {
  BUCKETS,
  classify,
  committed,
  defaultSprint,
  recentAverage,
  sprintIndices,
  summarize as sprintSummarize,
  velocities,
  type Summary as SprintSummary,
} from '../../src/domain/sprintReview';
import { burndown } from '../../src/views/sprint/pace/burndown';
import type { Overlay } from '../../src/views/sprint/pace/overlays';
import { cumulativeFlow } from '../../src/views/sprint/pace/cumulative-flow';
import { criticalPath as criticalPathChart } from '../../src/views/sprint/pace/critical-path';
import { cycleCard } from './cycle-card';
import { forecastChart } from '../../src/views/sprint/pace/forecast';
import type { PaceChart, PaceContext } from '../../src/views/sprint/pace/types';
import { velocity } from '../../src/views/sprint/pace/velocity';
import { linkedIds } from '../../src/views/waves/layout';
import { scheduleWaves, type WaveCapUnit } from '../../src/views/waves/schedule';
import { z } from 'zod';
import { ToolError, type SnapshotDoc } from './cli';
import { brief, buildContext, capped, cardOf, columnName, lineage, ref, type Context } from './context';
import { renderCharts, WIDTH, type Theme } from './render';

type Args = Record<string, unknown>;

/** What a tool may read besides the snapshot. */
export interface ToolEnv {
  /** The project's history (`adomap-cli history`), for the pace tools. Rejects with a ToolError. */
  history(req: HistoryRequest): Promise<HistoryResult>;
}

/** For a tool run without history (tests of the other tools). */
const NO_HISTORY: ToolEnv = {
  history: () => Promise.reject(new ToolError('No history available.')),
};

export interface Tool {
  name: string;
  description: string;
  /** Checks of the arguments that need no data, run before adomap-cli. Throws a ToolError. */
  precheck?(args: Args): void;
  /** Arguments, a strict zod object: the SDK validates them and lists them as JSON Schema. */
  inputSchema: z.ZodObject;
  run(ctx: Context, args: Args, env: ToolEnv): unknown;
  /** Answers as plain text (the string returned) instead of the JSON of `run`'s result. */
  text?(result: object): string;
  /** Pace tools: the Pace panel's charts of the answer, drawn when `image` is true. */
  charts?(
    ctx: Context,
    args: Args,
  ): { charts: PaceChart[]; input: PaceInput; workingOnly: boolean; overlays?: readonly Overlay[] };
}

const REFRESH_NOTE =
  'Reads the data the adomap desktop app last fetched (its cache). refresh: true fetches fresh data from the server ' +
  'through adomap-cli instead (read-only); a project the app has never refreshed needs it.';

const common = {
  project: z
    .string()
    .optional()
    .describe('Project name (any case) or id, as tracked in the app. Default: the project the app shows.'),
  refresh: z
    .boolean()
    .optional()
    .describe('Fetch fresh data from the server instead of reading the app cache. Slower.'),
  card_level: z
    .string()
    .optional()
    .describe(
      'Level name of the cards (dependencies, waves and sprints are computed between cards), e.g. "Stories". ' +
        'Default: the second visible level of the profile. get_project_summary lists the levels.',
    ),
  group_level: z
    .string()
    .optional()
    .describe(
      'Level name of the groups (rows of the map). Default: the first visible level of the profile; with card_level ' +
        'alone, the visible level above it. Must not be below the card level.',
    ),
};

/** `card_level` and `group_level` (level names, any case) as indices into the profile's levels. */
function levelOptions(profile: Profile, args: Args): MapOptions {
  const find = (key: string): number | undefined => {
    const name = str(args, key)?.trim();
    if (!name) return undefined;
    const i = profile.levels.findIndex((l) => l.name.toLowerCase() === name.toLowerCase());
    if (i < 0) {
      throw new ToolError(`${key}: no level named "${name}". Levels: ${profile.levels.map((l) => l.name).join(', ')}.`);
    }
    return i;
  };
  const cardLevel = find('card_level');
  const groupLevel = find('group_level');
  if (groupLevel !== undefined) {
    // The card level buildMap would take: as given, else the second visible level, else the group level.
    const card = cardLevel ?? visibleLevels(profile)[1] ?? groupLevel;
    if (groupLevel > card) {
      const name = (i: number): string => profile.levels[i]?.name ?? String(i);
      throw new ToolError(
        `group_level "${name(groupLevel)}" is below card_level "${name(card)}": groups hold cards, so pick a group ` +
          'level above the card level (or the same level for no groups).',
      );
    }
  }
  if (cardLevel === undefined) return groupLevel === undefined ? {} : { groupLevel };
  // A card level alone: group by the nearest visible level above it, or none (flat) at the top.
  const above = visibleLevels(profile).filter((i) => i < cardLevel);
  return { cardLevel, groupLevel: groupLevel ?? above[above.length - 1] ?? cardLevel };
}
const limitProp = (what: string, dflt: number) =>
  z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe(`Most ${what} to list (default ${dflt}). Counts always cover everything.`);
const optBool = (description: string) => z.boolean().optional().describe(description);
const optStr = (description: string) => z.string().optional().describe(description);
const itemId = z.number().int().describe('Work item id.');

/** The arguments every tool takes, then the tool's own; any other argument is refused. */
function schema(props: z.ZodRawShape): z.ZodObject {
  return z.strictObject({ ...common, ...props });
}

function str(args: Args, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new ToolError(`${key} must be a string.`);
  return v;
}
function bool(args: Args, key: string, dflt: boolean): boolean {
  const v = args[key];
  if (v === undefined || v === null) return dflt;
  if (typeof v !== 'boolean') throw new ToolError(`${key} must be true or false.`);
  return v;
}
function num(args: Args, key: string, dflt: number, min: number, max: number): number {
  const v = args[key];
  if (v === undefined || v === null) return dflt;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    throw new ToolError(`${key} must be a number from ${min} to ${max}.`);
  }
  return v;
}
function int(args: Args, key: string, dflt: number, min = 1, max = 500): number {
  const v = num(args, key, dflt, min, max);
  if (!Number.isInteger(v)) throw new ToolError(`${key} must be a whole number.`);
  return v;
}
function itemArg(ctx: Context, args: Args): WorkItem {
  const id = args.id;
  if (typeof id !== 'number' || !Number.isInteger(id))
    throw new ToolError('id must be a work item id (a whole number).');
  const it = ctx.byId.get(id);
  if (!it) {
    throw new ToolError(
      `Work item ${id} is not in the data of ${ctx.doc.project.name} (not fetched, hidden by the profile, or another project).`,
    );
  }
  return it;
}

/** Arguments shared by every tool: which project, and whether to fetch fresh data. */
export function sourceArgs(args: Args): { project?: string; refresh: boolean } {
  const project = str(args, 'project')?.trim();
  if (project === '') throw new ToolError('project must not be empty. Leave it out for the project the app shows.');
  return { ...(project !== undefined ? { project } : {}), refresh: bool(args, 'refresh', false) };
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

/** Open, with no open direct predecessor. A done card has nothing left to start. */
function isReadyCard(ctx: Context, card: number): boolean {
  const it = ctx.byId.get(card);
  return it !== undefined && !isDone(it) && ctx.ready.has(card);
}

/** get_waves' limit: unit and amount; cap_limit is needed with a unit. */
function capArgs(args: Args): { unit: WaveCapUnit; capLimit: number } {
  const unit = (str(args, 'cap_unit') ?? 'none') as WaveCapUnit;
  if (!['none', 'cards', 'points'].includes(unit)) throw new ToolError('cap_unit must be none, cards or points.');
  const capLimit = unit === 'none' ? 0 : num(args, 'cap_limit', NaN, Number.MIN_VALUE, 1e9);
  if (unit !== 'none' && Number.isNaN(capLimit)) throw new ToolError('cap_limit is needed with cap_unit.');
  return { unit, capLimit };
}

function forecastOut(f: Forecast | null): object | null {
  return (
    f && { sprints_left: f.sprints, remaining: round1(f.remaining), per_sprint: round1(f.perSprint), unit: f.unit }
  );
}

/**
 * The Rollup view's forecast of `work`: for the whole project with its teams (`forecastTeams`), each
 * team at its own pace on its own sprints, with dates (`teamsForecast`); else the average over the
 * snapshot's sprints.
 */
function rollupForecastOut(ctx: Context, work: readonly WorkItem[]): object | null {
  const teams = forecastTeams(ctx.doc.snapshot);
  if (!teams) return forecastOut(forecast(work, ctx.model.columns, ctx.asOf));
  const f = teamsForecast(work, teams, ctx.asOf);
  return (
    f && {
      by_date: true,
      done_by: localDay(lastDay(f.end)),
      extrapolated: f.extrapolated,
      remaining: round1(f.remaining),
      unit: f.unit,
      teams: f.parts.map((p) => ({
        team: p.team,
        sprints_left: p.sprints,
        remaining: round1(p.remaining),
        per_sprint: round1(p.perSprint),
        done_by: localDay(lastDay(p.end)),
        extrapolated: p.extrapolated,
      })),
      at_default_team_pace: f.moved.map((m) => ({ team: m.team, remaining: round1(m.remaining), why: m.why })),
      default_team: f.fallback,
    }
  );
}

function summaryOut(ctx: Context, s: Summary): object {
  const t = s.tally;
  const cols = ctx.model.columns;
  return {
    done: t.done,
    count: t.count,
    in_progress: t.inProgress,
    ...(t.points > 0 ? { points: t.points, done_points: t.donePoints } : {}),
    blocked: s.blocked,
    open_dependencies: s.deps,
    late: s.late,
    sprints: s.first === null ? null : { first: columnName(cols, s.first), last: columnName(cols, s.last) },
    unplanned_open_work: s.unplanned,
  };
}

/** Rollup of one item as the Rollup view shows a card: progress of what is below it, flags of it and below. */
function rollupOf(ctx: Context, it: WorkItem): { summary: Summary; work: WorkItem[] } {
  const desc = descendantsOf(it.id, ctx.kids);
  const work = desc.length > 0 ? desc : [it];
  const cols = ctx.model.columns;
  return {
    summary: summarize(work, [it, ...desc], ctx.doc.profile, ctx.asOf, columnLookup(cols), cols.length - 1),
    work,
  };
}

function sprintOut(c: MapColumn | undefined): object | null {
  return c ? { name: c.name, start: c.start, finish: c.finish } : null;
}

const getProjectSummary: Tool = {
  name: 'get_project_summary',
  description:
    'Overview of a project: profile, levels with progress, card totals (ready, blocked, late), dependencies and cycles, ' +
    `the current sprint and a forecast. ${REFRESH_NOTE}`,
  inputSchema: schema({}),
  run(ctx) {
    const { profile, snapshot } = ctx.doc;
    const cols = ctx.model.columns;
    const cards = ctx.rows.map((r) => r.item);
    const open = cards.filter((c) => !isDone(c));
    const t = tally(cards);
    const work = cards.flatMap((c) => rollupOf(ctx, c).work);
    return {
      profile: { name: profile.name, source: ctx.doc.profile_source },
      hierarchy: profile.levels.map((l) => {
        const lt = tally(snapshot.items.filter((it) => l.types.includes(it.item_type)));
        return {
          name: l.name,
          types: l.types,
          done: lt.done,
          count: lt.count,
          in_progress: lt.inProgress,
        };
      }),
      items: snapshot.items.length,
      cards: {
        count: t.count,
        done: t.done,
        in_progress: t.inProgress,
        ...(t.points > 0 ? { points: t.points, done_points: t.donePoints } : {}),
        ready: open.filter((c) => ctx.ready.has(c.id)).length,
      },
      blocked: snapshot.items.filter((it) => !isDone(it) && isBlocked(it, profile)).length,
      late: snapshot.items.filter((it) => isLate(it, ctx.asOf)).length,
      dependencies: { card_links: ctx.model.edges.length, cycles: ctx.model.cycles.length },
      current_sprint: sprintOut(cols[currentIndex(cols, ctx.asOf)]),
      forecast: rollupForecastOut(ctx, work),
      warnings: snapshot.warnings,
    };
  },
};

const getRollup: Tool = {
  name: 'get_rollup',
  description:
    'Progress rollup as in the Rollup view: per group (top level), done/total, points, blocked, open external ' +
    'dependencies, late items, sprint span and a forecast. With id: that item and each direct child. ' +
    `Done rows are left out unless include_done. ${REFRESH_NOTE}`,
  inputSchema: schema({
    id: z.number().int().optional().describe('Roll up this item and its direct children instead of the groups.'),
    include_done: optBool('Also list rows with nothing open (default false).'),
    limit: limitProp('rows', 50),
  }),
  run(ctx, args) {
    const includeDone = bool(args, 'include_done', false);
    const limit = int(args, 'limit', 50);
    const cols = ctx.model.columns;
    const hasOpen = (s: Summary): boolean => s.tally.count > s.tally.done;
    if (args.id !== undefined) {
      const it = itemArg(ctx, args);
      const own = rollupOf(ctx, it);
      const children = (ctx.kids.get(it.id) ?? [])
        .map((c) => ({ c, r: rollupOf(ctx, c) }))
        .filter(({ c, r }) => includeDone || !isDone(c) || hasOpen(r.summary));
      const list = capped(children, limit);
      return {
        item: brief(it),
        summary: summaryOut(ctx, own.summary),
        forecast: rollupForecastOut(ctx, own.work),
        children: list.items.map(({ c, r }) => ({ ...brief(c), ...summaryOut(ctx, r.summary) })),
        more_children: list.more,
      };
    }
    // Groups as the Rollup view computes them: the cards' work, or the group's own items when it has no card.
    const rows = ctx.model.groups.map((g) => {
      const cards = g.cells.flat();
      const work = cards.flatMap((c) => rollupOf(ctx, c).work);
      const subtree = cards.flatMap((c) => [c, ...descendantsOf(c.id, ctx.kids)]);
      const own = g.item ? descendantsOf(g.item.id, ctx.kids) : [];
      const fallback = cards.length > 0 ? null : own.length > 0 ? own : g.item ? [g.item] : [];
      const s = summarize(
        fallback ?? work,
        fallback ?? subtree,
        ctx.doc.profile,
        ctx.asOf,
        columnLookup(cols),
        cols.length - 1,
      );
      return { g, s, cards: cards.length, work: fallback ?? work };
    });
    const shown = rows.filter(({ g, s }) => includeDone || hasOpen(s) || (g.item !== null && !isDone(g.item)));
    const list = capped(shown, limit);
    return {
      groups: list.items.map(({ g, s, cards, work }) => ({
        group: g.item ? brief(g.item) : 'Ungrouped',
        cards,
        ...summaryOut(ctx, s),
        forecast: rollupForecastOut(ctx, work),
      })),
      more_groups: list.more,
      hidden_done_groups: rows.length - shown.length,
    };
  },
};

const getWaves: Tool = {
  name: 'get_waves',
  description:
    'Dependency waves as in the Waves view: wave 1 holds the cards that can start now, each later wave the cards ' +
    'whose predecessors sit in earlier waves. Also the ready cards, cycles, and an optional per-wave limit in cards ' +
    `or points that defers cards to later waves. ${REFRESH_NOTE}`,
  inputSchema: schema({
    cap_unit: z.enum(['none', 'cards', 'points']).optional().describe('Per-wave limit unit (default none).'),
    cap_limit: z.number().positive().optional().describe('Cards or points per wave, with cap_unit.'),
    include_done: optBool('List done and removed cards too (default false).'),
    include_unlinked: optBool(
      'Include cards with no dependency link at all (default false; they could start any time).',
    ),
    max_waves: limitProp('waves', 20),
    limit: limitProp('cards per wave', 50),
  }),
  precheck: (args) => void capArgs(args),
  run(ctx, args) {
    const { unit, capLimit } = capArgs(args);
    const includeDone = bool(args, 'include_done', false);
    const maxWaves = int(args, 'max_waves', 20);
    const limit = int(args, 'limit', 50);
    const { waves, edges, cycles } = ctx.model;
    if (waves === null) {
      return {
        waves: null,
        note: 'No dependency links between cards in this data. The profile decides which link types count as dependencies.',
      };
    }
    // As the Waves view: with no link between two cards, every card is unlinked and shown.
    const includeUnlinked = bool(args, 'include_unlinked', edges.length === 0);
    const cards = ctx.rows.map((r) => r.item);
    const items = new Map(cards.map((c) => [c.id, c]));
    const linked = linkedIds(edges);
    const sched = scheduleWaves({
      waves,
      edges,
      items,
      isDone,
      counts: (id) => includeUnlinked || linked.has(id),
      cap: { unit, limit: capLimit },
    });
    const shown = (c: WorkItem): boolean => (includeUnlinked || linked.has(c.id)) && (includeDone || !isDone(c));
    const byWave = new Map<number, WorkItem[]>();
    for (const c of cards) {
      const w = sched.waves.get(c.id);
      if (w === undefined || !shown(c)) continue;
      byWave.set(w, [...(byWave.get(w) ?? []), c]);
    }
    const order = [...byWave.keys()].sort((a, b) => a - b);
    const inCycle = new Set(cycles.flat());
    const behind = cards.filter((c) => !waves.has(c.id) && !inCycle.has(c.id) && !isDone(c));
    const ready = cards.filter((c) => !isDone(c) && ctx.ready.has(c.id) && (includeUnlinked || linked.has(c.id)));
    return {
      waves: order.slice(0, maxWaves).map((w) => {
        const list = capped(byWave.get(w) ?? [], limit);
        return {
          wave: w + 1,
          open: (byWave.get(w) ?? []).filter((c) => !isDone(c)).length,
          items: list.items.map((c) => {
            const d = sched.deferred.get(c.id);
            return {
              ...brief(c),
              ...(c.points !== null ? { points: c.points } : {}),
              ...(d !== undefined ? { ready_in_wave: d + 1 } : {}),
            };
          }),
          more: list.more,
        };
      }),
      more_waves: Math.max(0, order.length - maxWaves),
      ready: capped(ready, limit).items.map(brief),
      ready_count: ready.length,
      unlinked_open: cards.filter((c) => !linked.has(c.id) && !isDone(c)).length,
      ...(edges.length === 0
        ? {
            note:
              'No dependency links between cards at these levels: every card is in wave 1. The links in this data ' +
              'join items that roll up to no card or to the same card; try another card_level.',
          }
        : {}),
      cycles: cycles.map((ids) => ids.map((id) => ref(ctx, id))),
      behind_cycle: behind.map((c) => c.id),
      ...(unit !== 'none'
        ? {
            cap: {
              unit,
              limit: capLimit,
              deferred: sched.deferred.size,
              ...(unit === 'points'
                ? {
                    unestimated: sched.unestimated,
                    unestimated_cost: sched.unestimatedCost === null ? null : round1(sched.unestimatedCost),
                  }
                : {}),
            },
          }
        : {}),
    };
  },
};

const getBlockers: Tool = {
  name: 'get_blockers',
  description:
    'Blocked items (in a blocked state of the profile, or flagged by its blocked flag field) with age and how much open work they hold up downstream and ' +
    'below; external dependencies with the cards waiting on them; and open cards waiting on open predecessors. ' +
    REFRESH_NOTE,
  inputSchema: schema({ limit: limitProp('rows per list', 50) }),
  run(ctx, args) {
    const limit = int(args, 'limit', 50);
    const profile = ctx.doc.profile;
    const inp = { byId: ctx.byId, profile, links: ctx.links, asOf: ctx.asOf, cardIds: ctx.cardIds };
    const haveBlocked = tellsBlocked(profile);
    const haveDeps = profile.dependency_types.length > 0;
    const blocked = haveBlocked ? blockedRows(inp) : [];
    const deps = haveDeps ? dependencyRows(inp) : { open: [], closed: [] };
    const waiting = ctx.rows
      .map((r) => r.item)
      .filter((c) => !isDone(c) && !ctx.ready.has(c.id))
      .map((c) => ({
        ...brief(c),
        open_predecessors: (ctx.links.before.get(c.id) ?? [])
          .filter((p) => {
            const it = ctx.byId.get(p);
            return it !== undefined && !isDone(it);
          })
          .map((p) => ref(ctx, p)),
      }));
    const b = capped(blocked, limit);
    const d = capped(deps.open, limit);
    const w = capped(waiting, limit);
    return {
      summary: blockerSummary(blocked, deps.open.length),
      blocked: haveBlocked
        ? {
            items: b.items.map((r) => ({
              ...brief(r.item),
              age_days: r.age,
              reason: r.item.blocked_reason,
              parent: r.parentTitle,
              holds_up: r.holdsUp,
            })),
            more: b.more,
          }
        : { off: 'The profile names no blocked states and no blocked flag field.' },
      external_dependencies: haveDeps
        ? {
            open: d.items.map((r) => ({
              ...brief(r.item),
              age_days: r.age,
              late: r.late,
              target: r.item.target,
              owner: r.item.external_owner,
              parent: r.parentTitle,
              waiting: r.waiting.map(brief),
              affects: r.affects,
            })),
            more_open: d.more,
            closed: deps.closed.length,
          }
        : { off: 'The profile names no dependency types.' },
      waiting_on_predecessors: { items: w.items, more: w.more },
    };
  },
};

const RULE_KEYS = [
  'stale',
  'notStarted',
  'carryOver',
  'doneLate',
  'noEstimate',
  'noOwner',
  'orphan',
  'mismatch',
  'lateTarget',
  'blockedNoReason',
  'next',
] as const satisfies readonly RuleKey[];

const getAttention: Tool = {
  name: 'get_attention',
  description:
    'The Attention rules: stale work, not started in the current sprint, carry-over, done late, missing estimate or ' +
    'owner, orphans, parent/child state mismatch, late targets, blocked without a reason, and what is next. A rule ' +
    `whose data the profile lacks says so in "off". ${REFRESH_NOTE}`,
  inputSchema: schema({
    stale_days: z.number().int().min(1).max(3650).optional().describe('Days without change for "stale" (default 14).'),
    rules: z.array(z.enum(RULE_KEYS)).optional().describe('Only these rules (default all).'),
    limit: limitProp('hits per rule', 25),
  }),
  run(ctx, args) {
    const staleDays = int(args, 'stale_days', 14, 1, 3650);
    const limit = int(args, 'limit', 25);
    const only = args.rules;
    if (
      only !== undefined &&
      (!Array.isArray(only) || only.some((k) => !(RULE_KEYS as readonly string[]).includes(k as string)))
    ) {
      throw new ToolError(`rules must list rule keys: ${RULE_KEYS.join(', ')}.`);
    }
    const results = runRules({
      items: ctx.doc.snapshot.items,
      cards: ctx.rows.map((r) => ({ item: r.item, column: r.column, grouped: r.group !== null })),
      columns: ctx.model.columns,
      profile: ctx.doc.profile,
      asOf: ctx.asOf,
      ready: ctx.ready,
      staleDays,
    });
    return {
      rules: results
        .filter((r) => only === undefined || (only as string[]).includes(r.key))
        .map((r) => {
          const hits = capped(r.hits, limit);
          return {
            key: r.key,
            title: r.title,
            ...(r.off !== null ? { off: `needs ${r.off}` } : {}),
            count: r.hits.length,
            hits: hits.items.map((h) => ({ ...ref(ctx, h.id), detail: h.detail })),
            more: hits.more,
          };
        }),
    };
  },
};

const getDependencyChain: Tool = {
  name: 'get_dependency_chain',
  description:
    'Everything upstream (must finish first) and downstream (waits on it) of an item, through card-level dependency ' +
    'links, with its direct predecessors and successors, wave, and parent lineage. ' +
    REFRESH_NOTE,
  inputSchema: schema({ id: itemId, limit: limitProp('items per direction', 100) }),
  run(ctx, args) {
    const it = itemArg(ctx, args);
    const limit = int(args, 'limit', 100);
    const card = cardOf(ctx, it.id);
    const itemLinks = ctx.doc.snapshot.dependencies;
    const base = {
      item: brief(it),
      lineage: lineage(ctx, it.id).map(brief),
      children: (ctx.kids.get(it.id) ?? []).length,
      item_predecessors: itemLinks.filter((d) => d.successor === it.id).map((d) => ref(ctx, d.predecessor)),
      item_successors: itemLinks.filter((d) => d.predecessor === it.id).map((d) => ref(ctx, d.successor)),
    };
    if (card === null) {
      return { ...base, card: null, note: 'Above the card level: the chain is computed between cards.' };
    }
    const c = chain(card, ctx.links);
    const out = (ids: Iterable<number>): { items: object[]; more: number } => {
      const list = capped(
        [...ids].sort((a, b) => a - b),
        limit,
      );
      return {
        items: list.items.map((id) => {
          const x = ctx.byId.get(id);
          return { ...ref(ctx, id), done: x ? isDone(x) : null };
        }),
        more: list.more,
      };
    };
    const wave = ctx.model.waves?.get(card);
    return {
      ...base,
      card: card === it.id ? 'self' : ref(ctx, card),
      wave: wave === undefined ? null : wave + 1,
      on_cycle: ctx.model.cycles.some((cy) => cy.includes(card)),
      ready: isReadyCard(ctx, card),
      direct_predecessors: (ctx.links.before.get(card) ?? []).map((id) => ref(ctx, id)),
      direct_successors: (ctx.links.after.get(card) ?? []).map((id) => ref(ctx, id)),
      upstream: out(c.upstream),
      downstream: out(c.downstream),
    };
  },
};

const NO_ITERATIONS = 'No iterations in this project.';

/** The cards of a column (sprint), in every group. */
function cardsIn(ctx: Context, col: number): WorkItem[] {
  return ctx.model.groups.flatMap((g) => g.cells[col] ?? []);
}

/**
 * The `sprint` argument (name or iteration path, any case) as a column index; without it, the
 * Sprint view's default: the current sprint, else the last started. Null without iterations.
 */
function pickSprint(ctx: Context, args: Args): number | null {
  const { columns } = ctx.model;
  const sprints = sprintIndices(columns);
  const asked = str(args, 'sprint')?.trim();
  const want = asked?.toLowerCase();
  if (!want) {
    const open = columns.map((_, i) => cardsIn(ctx, i).some((it) => !isDone(it)));
    return defaultSprint(columns, ctx.asOf, open);
  }
  const chosen = sprints.find(
    (i) => columns[i]?.name.toLowerCase() === want || columns[i]?.path?.toLowerCase() === want,
  );
  if (chosen === undefined) {
    const names = sprints.map((i) => columns[i]?.name).join(', ');
    throw new ToolError(`No sprint named "${asked}". Sprints: ${names || 'none'}.`);
  }
  return chosen;
}

const getSprintReview: Tool = {
  name: 'get_sprint_review',
  description:
    'Sprint review as in the Sprint view: committed vs done, done late, in progress, blocked, not started and ' +
    'removed (counts and points), per group, the items, and velocity of finished sprints against the plan. ' +
    `Default sprint: the current one, else the last started. ${REFRESH_NOTE}`,
  inputSchema: schema({
    sprint: optStr('Sprint name or iteration path (any case). Default: the current sprint.'),
    limit: limitProp('items', 100),
  }),
  run(ctx, args) {
    const { columns, groups } = ctx.model;
    const profile = ctx.doc.profile;
    const limit = int(args, 'limit', 100);
    const sprints = sprintIndices(columns);
    const cardsIn = (col: number, gi?: number): WorkItem[] =>
      groups.flatMap((g, i) => (gi === undefined || gi === i ? (g.cells[col] ?? []) : []));
    const chosen = pickSprint(ctx, args);
    if (chosen === null) return { sprint: null, note: NO_ITERATIONS };
    const cur = chosen;
    const col = columns[cur] as MapColumn;
    const usePoints = profile.fields.points !== null;
    const amount = (a: { count: number; points: number }): object => (usePoints ? a : { count: a.count });
    const sumOut = (s: SprintSummary): object => ({
      committed: amount(committed(s)),
      ...Object.fromEntries(BUCKETS.map((b) => [b, amount(s[b])])),
    });
    const items = cardsIn(cur);
    const perSprint = new Map(
      sprints.map((i) => [i, sprintSummarize(cardsIn(i), columns[i]?.finish ?? null, profile)]),
    );
    const vel = velocities(columns, perSprint, ctx.asOf, cur, usePoints);
    const before = vel.filter((v) => v.index < cur).map((v) => v.value);
    const avg = recentAverage(before);
    const planned = (i: number): number => {
      const c = committed(perSprint.get(i) ?? sprintSummarize([], null, profile));
      return usePoints ? c.points : c.count;
    };
    const next = sprints[sprints.indexOf(cur) + 1];
    const list = capped(items, limit);
    return {
      sprint: { ...sprintOut(col), finished: isFinished(col, ctx.asOf) },
      unit: usePoints ? 'points' : 'items',
      ...sumOut(perSprint.get(cur) ?? sprintSummarize(items, col.finish, profile)),
      by_group: groups
        .map((g, gi) => ({ g, its: cardsIn(cur, gi) }))
        .filter(({ its }) => its.length > 0)
        .map(({ g, its }) => ({
          group: g.item ? brief(g.item) : 'Ungrouped',
          ...sumOut(sprintSummarize(its, col.finish, profile)),
        })),
      items: list.items.map((it) => ({
        ...brief(it),
        bucket: classify(it, col.finish, profile),
        ...(usePoints && it.points !== null ? { points: it.points } : {}),
      })),
      more_items: list.more,
      velocity: vel.map((v) => ({ sprint: v.name, done: round1(v.value) })),
      recent_average: avg === null ? null : round1(avg),
      planned: round1(planned(cur)),
      ...(next !== undefined
        ? { next_sprint: { name: columns[next]?.name ?? '', planned: round1(planned(next)) } }
        : {}),
    };
  },
};

const searchItems: Tool = {
  name: 'search_items',
  description:
    'Finds work items by title text or id, optionally by type and state. Returns ids, titles, types, states and ' +
    `where they sit. ${REFRESH_NOTE}`,
  inputSchema: schema({
    query: optStr('Text in the title, or an id ("#123" or "123"). Empty: every item.'),
    type: optStr('Work item type name (any case).'),
    state: optStr('State name (any case).'),
    open_only: optBool('Leave out done and removed items (default false).'),
    limit: limitProp('items', 25),
  }),
  run(ctx, args) {
    const query = str(args, 'query') ?? '';
    const type = str(args, 'type')?.toLowerCase();
    const state = str(args, 'state')?.toLowerCase();
    const limit = int(args, 'limit', 25);
    const filters = {
      ...noFilters,
      query,
      status: bool(args, 'open_only', false) ? ('open' as const) : ('all' as const),
    };
    const hits = ctx.doc.snapshot.items.filter(
      (it) =>
        matchesFilters(it, filters, true) &&
        (type === undefined || it.item_type.toLowerCase() === type) &&
        (state === undefined || it.state.toLowerCase() === state),
    );
    const list = capped(hits, limit);
    return {
      count: hits.length,
      items: list.items.map((it) => ({
        ...brief(it),
        parent: it.parent,
        iteration: it.iteration || null,
        assignee: it.assignee,
      })),
      more: list.more,
    };
  },
};

const getItem: Tool = {
  name: 'get_item',
  description:
    'One work item: its fields (state, iteration, points, priority, dates, assignee, blocked reason), parent and ' +
    `children, dependency links, wave and readiness. ${REFRESH_NOTE}`,
  inputSchema: schema({ id: itemId }),
  run(ctx, args) {
    const it = itemArg(ctx, args);
    const card = cardOf(ctx, it.id);
    const kids = ctx.kids.get(it.id) ?? [];
    const deps = ctx.doc.snapshot.dependencies;
    const wave = card === null ? undefined : ctx.model.waves?.get(card);
    return {
      ...brief(it),
      state_category: it.state_category,
      iteration: it.iteration || null,
      points: it.points,
      priority: it.priority,
      rank: it.rank,
      assignee: it.assignee,
      tags: it.tags,
      blocked: isBlocked(it, ctx.doc.profile),
      blocked_reason: it.blocked_reason,
      external_owner: it.external_owner,
      changed: it.changed,
      state_changed: it.state_changed,
      age_in_state_days: ageOf(it, ctx.asOf),
      closed: it.closed,
      target: it.target,
      late: isLate(it, ctx.asOf),
      days_since_change: daysSince(it.changed, ctx.asOf),
      url: it.url,
      parent: it.parent === null ? null : ref(ctx, it.parent),
      children: {
        count: kids.length,
        open: kids.filter((k) => !isDone(k)).length,
        items: kids.slice(0, 50).map(brief),
      },
      predecessors: deps.filter((d) => d.successor === it.id).map((d) => ref(ctx, d.predecessor)),
      successors: deps.filter((d) => d.predecessor === it.id).map((d) => ref(ctx, d.successor)),
      card: card === null ? null : card === it.id ? 'self' : ref(ctx, card),
      wave: wave === undefined ? null : wave + 1,
      ready: card !== null && isReadyCard(ctx, card),
    };
  },
};

// The pace tools: the numbers of the Sprint view's Pace panel, from the same calculations
// (src/domain/pace/), with no filter (every card counts).

const PACE_NOTE =
  'Numbers of the Pace panel of the Sprint view, computed as the app computes them. Reads the history of the ' +
  'project through adomap-cli: past instants from the app cache, the others (always "now") from the server, read-only.';

/** The pace calculations' input for a sprint: the Sprint view with no filter. */
function paceOf(ctx: Context, sprint: number): PaceInput {
  const { model, links, asOf, doc } = ctx;
  return {
    model,
    profile: doc.profile,
    links,
    asOf,
    calendar: doc.snapshot.calendar,
    sprint,
    usePoints: doc.profile.fields.points !== null,
    visible: () => true,
    // The whole project's teams (absent from a team's snapshot): the forecast runs each at its own pace.
    teams: forecastTeams(doc.snapshot) ?? undefined,
    team: snapshotTeam(doc.snapshot),
  };
}

/**
 * The Pace panel's note when the card level has no story points and another level has: the points
 * tools answer it instead of zeros, naming the `card_level` to ask with. Null otherwise.
 */
function pointsOff(ctx: Context): string | null {
  const at = pointsLevel(ctx.doc.profile, ctx.model, ctx.byId.values());
  // Points below the cards: the points tools count there (`pointsArg`).
  if (at.kind === 'here' || at.level > ctx.model.cardLevel) return null;
  return `${at.note} Ask with card_level "${ctx.doc.profile.levels[at.level]?.name ?? ''}".`;
}

/** The sprint asked for (or the default), as the pace input; a ToolError without iterations. */
function paceArg(ctx: Context, args: Args): PaceInput {
  const sprint = pickSprint(ctx, args);
  if (sprint === null) throw new ToolError(NO_ITERATIONS);
  return paceOf(ctx, sprint);
}

/** `paceArg` for the tools that count story points: on the level below the cards that carries them (`pointedInput`). */
function pointsArg(ctx: Context, args: Args): PaceInput {
  return pointedInput(paceArg(ctx, args), ctx.byId.values());
}

/** `YYYY-MM-DD` of a local time in ms. */
function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function sprintOf(input: PaceInput): object | null {
  return sprintOut(input.model.columns[input.sprint]);
}

/** The pace tools' arguments: their own, the sprint, and the image ones. */
function paceSchema(props: z.ZodRawShape): z.ZodObject {
  return schema({
    sprint: sprintArg,
    ...props,
    image: optBool('Also return the chart as a PNG image, drawn as the app draws it (default false).'),
    theme: z.enum(['light', 'dark']).optional().describe('Colours of the image (default light).'),
    width: z
      .number()
      .int()
      .optional()
      .describe(`Width of the image in px (default ${WIDTH.default}; ${WIDTH.min} to ${WIDTH.max}).`),
  });
}

const sprintArg = optStr(
  'Sprint name or iteration path (any case). Default: the current sprint, else the last started.',
);

/** The burndown image's `overlays` argument. */
const OVERLAYS: readonly string[] = ['usual', 'scope', 'per_day'];
function overlaysArg(args: Args): Overlay[] {
  const v = args['overlays'];
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((o): o is Overlay => OVERLAYS.includes(String(o)))) {
    throw new ToolError('overlays must be a list of usual, scope or per_day.');
  }
  return [...new Set(v)];
}

const getSprintBurndown: Tool = {
  name: 'get_sprint_burndown',
  description:
    'Sprint burndown as in the Pace panel: open story points at the start of the sprint and at the end of each day, ' +
    'split into ready, in progress and blocked or waiting (blocked state, or an open predecessor), against the ideal ' +
    'line; non-working days of the team, and what each day completed, added or newly blocked; and the usual sprint: ' +
    'the median and range of the last finished sprints (up to 6) at the same share of the sprint elapsed, with a status ' +
    'line (behind, ahead of or on the usual pace: within 10 percentage points of the median); the story points ' +
    'completed and added each day; and the scope: the total points of the sprint (open and completed) at each point, ' +
    'with the cards added, removed (moved out of the sprint or set to a removed state) and re-estimated since the ' +
    'point before (a re-estimate counts by its difference, apart from added and removed). ' +
    'days_mode "working" leaves the non-working days out of the axis. The JSON is always complete. The image ' +
    'draws the essentials (the three layers, the ideal line, non-working days) and, with `overlays`, any of: ' +
    '"usual" (the usual sprint\'s line), "scope" (the scope line and its markers), "per_day" (the per-day bars). ' +
    PACE_NOTE,
  inputSchema: paceSchema({
    days_mode: z
      .enum(['all', 'working'])
      .optional()
      .describe('"all" (default): every day; "working": the team\'s working days only.'),
    overlays: z
      .array(z.enum(['usual', 'scope', 'per_day']))
      .optional()
      .describe('What the image draws besides the essentials (default none, as in the app). The JSON is not affected.'),
  }),
  charts: (ctx, args) => ({
    charts: [burndown],
    input: pointsArg(ctx, args),
    workingOnly: str(args, 'days_mode') === 'working',
    overlays: overlaysArg(args),
  }),
  async run(ctx, args, env) {
    const mode = str(args, 'days_mode') ?? 'all';
    if (mode !== 'all' && mode !== 'working') throw new ToolError('days_mode must be all or working.');
    const input = pointsArg(ctx, args);
    const plan = burndownPlan(input);
    if ('note' in plan) return { sprint: sprintOf(input), note: plan.note, summary: plan.note };
    const off = pointsOff(ctx);
    if (off) return { sprint: sprintOf(input), note: off, summary: off };
    const history = await env.history(plan.request);
    const days = burndownDays(input.calendar, plan.bounds, mode === 'working');
    const counts = countsIn(input);
    const points = burndownSeries(plan, history.snapshots, input.profile, counts, days);
    const start = points[0] ? burndownTotal(points[0]) : 0;
    // The usual sprint: each finished sprint's own burndown request, as the chart sends them.
    const sources = usualPlan(input);
    const past = await Promise.all(
      sources.map((src) =>
        env.history(src.plan.request).then(
          (r) => r.snapshots,
          () => null,
        ),
      ),
    );
    const usual = usualFrom(
      input,
      sources,
      past,
      points,
      days.only,
      sprintStart(plan, history.snapshots, input.profile, counts),
    );
    const flow = perDayFlow(points);
    const scope = scopeSeries(plan, history.snapshots, counts, points);
    const scopeLine = scopeSentence(scope);
    const busiest = busiestDay(flow);
    const addedTotal = flow.reduce((a, d) => a + (d.added ?? 0), 0);
    const ids = (list: readonly { id: number }[]): number[] => list.map((m) => m.id);
    const reached = points.filter((p) => p.remaining !== null);
    const last = reached.at(-1);
    const sprint = input.model.columns[input.sprint]?.name ?? '';
    const blocked = last?.remaining?.blocked ?? 0;
    return {
      sprint: sprintOf(input),
      unit: 'points',
      days_mode: days.only ? 'working' : 'all',
      ...(mode === 'working' && !days.only
        ? { note: 'Working days only changes nothing here: no team calendar, or no non-working day in the sprint.' }
        : {}),
      team_calendar: input.calendar !== null,
      start_points: round1(start),
      days: points.map((p) => {
        const r = p.remaining;
        const ev = p.events;
        return {
          day: p.day ? localDay(p.day.getTime()) : null,
          label: p.label,
          ...(r
            ? {
                ready: round1(r.ready),
                in_progress: round1(r.progress),
                blocked_or_waiting: round1(r.blocked),
                remaining: round1(burndownTotal(p)),
              }
            : { reached: false }),
          ideal: round1(start * p.ideal),
          ...(p.off ? { non_working: true } : {}),
          ...(p.folded > 0 ? { non_working_after: p.folded } : {}),
          ...(p.sofar ? { so_far: true } : {}),
          ...(ev && ev.completed.length > 0 ? { completed: ids(ev.completed) } : {}),
          ...(ev && ev.added.length > 0 ? { added: ids(ev.added) } : {}),
          ...(ev && ev.blocked.length > 0 ? { became_blocked_or_waiting: ids(ev.blocked) } : {}),
        };
      }),
      usual: usualOut(usual, points, 'note' in usual ? start : usual.start),
      scope: scope.map((sp) => {
        const p = points[sp.x];
        const d = scopeSums(sp);
        const cards = (list: readonly ScopeCard[]) =>
          list.map((c) => ({ id: c.id, points: round1(c.points), ...(c.why ? { why: c.why } : {}) }));
        return {
          day: p?.day ? localDay(p.day.getTime()) : null,
          label: p?.label ?? '',
          ...(sp.total === null
            ? { reached: false }
            : {
                total: round1(sp.total),
                added: round1(d.added),
                removed: round1(d.removed),
                reestimated: round1(d.reestimated),
                ...(sp.added.length > 0 ? { added_items: cards(sp.added) } : {}),
                ...(sp.removed.length > 0 ? { removed_items: cards(sp.removed) } : {}),
                ...(sp.reestimated.length > 0 ? { reestimated_items: cards(sp.reestimated) } : {}),
              }),
          ...(p?.sofar ? { so_far: true } : {}),
        };
      }),
      per_day: flow.map((d) => {
        const p = points[d.x];
        return {
          day: p?.day ? localDay(p.day.getTime()) : null,
          label: p?.label ?? '',
          ...(d.completed === null
            ? { reached: false }
            : { completed: round1(d.completed), added: round1(d.added ?? 0) }),
          ...(d.off ? { non_working: true } : {}),
          ...(d.folded > 0 ? { non_working_after: d.folded } : {}),
          ...(d.sofar ? { so_far: true } : {}),
        };
      }),
      warnings: history.warnings,
      summary:
        (last
          ? `${sprint}: ${round1(burndownTotal(last))} of ${round1(start)} pts left at ${last.label === 'Start' ? 'the start' : `the end of ${last.label}${last.sofar ? ', so far' : ''}`} ` +
            `(ideal ${round1(start * last.ideal)}), ${round1(blocked)} blocked or waiting; ${reached.length - 1} of ${points.length - 1} ${days.only ? 'working ' : ''}days reached.`
          : `${sprint}: no history for this sprint yet.`) +
        ('note' in usual ? ` ${usual.note}` : usual.status ? ` ${usualSentence(usual.status)}` : '') +
        (last && last.x > 0
          ? ` Per day: ${busiest ? `most points completed on ${points[busiest.x]?.label ?? ''} (${round1(busiest.completed ?? 0)})` : 'no points completed yet'}` +
            `, ${round1(addedTotal)} pts added after the start.`
          : '') +
        (scopeLine ? ` ${scopeLine}` : ''),
    };
  },
};

/** The usual sprint of `get_sprint_burndown`: per point of the sprint, the band in shares and in its points. */
function usualOut(
  usual: Usual,
  points: readonly { x: number; label: string; day: Date | null }[],
  start: number,
): object {
  if ('note' in usual) return { note: usual.note };
  const pct = (share: number): number => round1(share * 100);
  return {
    sprints: usual.curves.map((c) => ({ sprint: c.name, start_points: round1(c.start) })),
    band: 'median and range (min to max) of the sprints, at the same share of the sprint elapsed',
    days: points.map((p) => {
      const b = usual.band[p.x];
      return {
        day: p.day ? localDay(p.day.getTime()) : null,
        label: p.label,
        elapsed_pct: pct(b?.f ?? 0),
        left_pct: { median: pct(b?.median ?? 0), low: pct(b?.low ?? 0), high: pct(b?.high ?? 0) },
        points: {
          median: round1(start * (b?.median ?? 0)),
          low: round1(start * (b?.low ?? 0)),
          high: round1(start * (b?.high ?? 0)),
        },
      };
    }),
    status: usual.status
      ? {
          pace: usual.status.pace,
          day: usual.status.day,
          usual_left_pct: pct(usual.status.usual),
          now_left_pct: pct(usual.status.now),
          tolerance_pct: pct(USUAL_TOLERANCE),
          rule: `on the usual pace within ${pct(USUAL_TOLERANCE)} percentage points of the median left, else behind or ahead`,
          line: usualSentence(usual.status),
        }
      : null,
  };
}

const getCumulativeFlow: Tool = {
  name: 'get_cumulative_flow',
  description:
    'Cumulative flow as in the Pace panel: story points of the sprint by state category (completed, resolved, in ' +
    'progress, not started) at the start of the sprint and at the end of each day, the same days and snapshots as ' +
    'the burndown; work in progress (in progress plus resolved) and its trend. Removed items are left out. ' +
    `days_mode "working" leaves the non-working days out of the axis. ${PACE_NOTE}`,
  inputSchema: paceSchema({
    days_mode: z
      .enum(['all', 'working'])
      .optional()
      .describe('"all" (default): every day; "working": the team\'s working days only.'),
  }),
  charts: (ctx, args) => ({
    charts: [cumulativeFlow],
    input: pointsArg(ctx, args),
    workingOnly: str(args, 'days_mode') === 'working',
  }),
  async run(ctx, args, env) {
    const mode = str(args, 'days_mode') ?? 'all';
    if (mode !== 'all' && mode !== 'working') throw new ToolError('days_mode must be all or working.');
    const input = pointsArg(ctx, args);
    const plan = burndownPlan(input);
    if ('note' in plan) return { sprint: sprintOf(input), note: plan.note, summary: plan.note };
    const off = pointsOff(ctx);
    if (off) return { sprint: sprintOf(input), note: off, summary: off };
    const history = await env.history(plan.request);
    const days = burndownDays(input.calendar, plan.bounds, mode === 'working');
    const points = cumulativeFlowSeries(plan, history.snapshots, countsIn(input), days);
    const reached = points.filter((p) => p.flow !== null);
    const first = reached[0]?.flow;
    const last = reached.at(-1);
    const sprint = input.model.columns[input.sprint]?.name ?? '';
    const wip = reached.map((p) => (p.flow ? flowWip(p.flow) : 0));
    const peak = Math.max(0, ...wip);
    const peakAt = reached[wip.indexOf(peak)];
    const from = first ? flowWip(first) : 0;
    const to = last?.flow ? flowWip(last.flow) : 0;
    const trend = to > from ? 'is up' : to < from ? 'is down' : 'is unchanged';
    const at = (p: { label: string; sofar?: boolean }): string =>
      p.label === 'Start' ? 'the start' : `the end of ${p.label}${p.sofar ? ', so far' : ''}`;
    return {
      sprint: sprintOf(input),
      unit: 'points',
      days_mode: days.only ? 'working' : 'all',
      ...(mode === 'working' && !days.only
        ? { note: 'Working days only changes nothing here: no team calendar, or no non-working day in the sprint.' }
        : {}),
      team_calendar: input.calendar !== null,
      days: points.map((p) => {
        const f = p.flow;
        return {
          day: p.day ? localDay(p.day.getTime()) : null,
          label: p.label,
          ...(f
            ? {
                completed: round1(f.completed),
                resolved: round1(f.resolved),
                in_progress: round1(f.in_progress),
                not_started: round1(f.proposed),
                total: round1(flowTotal(f)),
                work_in_progress: round1(flowWip(f)),
              }
            : { reached: false }),
          ...(p.off ? { non_working: true } : {}),
          ...(p.folded > 0 ? { non_working_after: p.folded } : {}),
          ...(p.sofar ? { so_far: true } : {}),
        };
      }),
      warnings: history.warnings,
      summary:
        last?.flow && first
          ? `${sprint}: ${round1(flowTotal(last.flow))} pts at ${at(last)}: ${round1(last.flow.completed)} completed, ` +
            `${round1(last.flow.resolved)} resolved, ${round1(last.flow.in_progress)} in progress, ${round1(last.flow.proposed)} not started. ` +
            `Work in progress ${trend}: ${round1(from)} pts at ${at(reached[0] ?? { label: 'Start' })}, ${round1(to)} at the last point` +
            (peak > 0 && peakAt ? `, peak ${round1(peak)} at ${at(peakAt)}.` : '.')
          : `${sprint}: no history for this sprint yet.`,
    };
  },
};

const getVelocity: Tool = {
  name: 'get_velocity',
  description:
    'Velocity as in the Pace panel: story points (or items, without a points field) done in each of the last ' +
    'finished sprints, the running sprint so far, and the average of the last 3 sprints finished before the ' +
    "selected one (the Sprint view's plan line). For the whole project with its teams, as the chart: all_teams (every " +
    "team's points on the default team's sprints) first, then teams (each team on its own sprints). " +
    REFRESH_NOTE,
  inputSchema: paceSchema({
    last: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe(`Finished sprints to list (default ${VELOCITY_SPRINTS}).`),
  }),
  charts: (ctx, args) => ({ charts: [velocity], input: pointsArg(ctx, args), workingOnly: false }),
  run(ctx, args) {
    const last = int(args, 'last', VELOCITY_SPRINTS, 1, 50);
    const input = pointsArg(ctx, args);
    const off = input.usePoints ? pointsOff(ctx) : null;
    if (off) return { selected_sprint: input.model.columns[input.sprint]?.name ?? null, note: off, summary: off };
    const unit = input.usePoints ? 'points' : 'items';
    // The whole project with its teams, as the chart: all teams on the default team's sprints first,
    // then each team on its own sprints. The project's iterations in one list would mix the teams' sprints.
    const teams = teamVelocities(input, last);
    if (teams && teams.length > 0) {
      const all = allTeamsVelocity(input, teams, last);
      const allFinished = all?.entries.filter((e) => !e.running) ?? [];
      const allRunning = all?.entries.find((e) => e.running);
      const perTeam = teams.map((t) => {
        const run = t.data.entries.find((e) => e.running);
        return {
          team: t.team,
          default: t.isDefault,
          sprints: t.data.entries.filter((e) => !e.running).map((e) => ({ sprint: e.name, done: round1(e.value) })),
          running: run ? { sprint: run.name, done_so_far: round1(run.value) } : null,
          average_last_3: t.data.average && { value: round1(t.data.average.value), sprints: t.data.average.n },
        };
      });
      const teamLine = perTeam
        .map((t) => `${t.team}${t.average_last_3 ? ` ${t.average_last_3.value}` : ' no average'}`)
        .join(', ');
      return {
        selected_sprint: input.model.columns[input.sprint]?.name ?? null,
        unit,
        all_teams: all && {
          on_sprints_of: all.team,
          sprints: allFinished.map((e) => ({
            sprint: e.name,
            done: round1(e.value),
            by_team: e.parts.map((p) => ({ team: p.team, done: round1(p.value) })),
          })),
          running: allRunning ? { sprint: allRunning.name, done_so_far: round1(allRunning.value) } : null,
          average_last_3: all.average && { value: round1(all.average.value), sprints: all.average.n },
        },
        teams: perTeam,
        summary:
          (all
            ? `All teams on ${all.team}'s sprints, ${allFinished.length} finished: ` +
              `${allFinished.map((e) => round1(e.value)).join(', ') || 'none'} ${unit}` +
              (all.average ? `; average of the last ${all.average.n}: ${round1(all.average.value)}` : '') +
              (allRunning ? `; ${allRunning.name} so far: ${round1(allRunning.value)}. ` : '. ')
            : '') + `Average of the last 3 by team: ${teamLine}.`,
      };
    }
    const { entries, average } = velocityData(input, last);
    const running = entries.find((e) => e.running);
    const finished = entries.filter((e) => !e.running);
    return {
      selected_sprint: input.model.columns[input.sprint]?.name ?? null,
      unit,
      sprints: finished.map((e) => ({ sprint: e.name, done: round1(e.value) })),
      running: running ? { sprint: running.name, done_so_far: round1(running.value) } : null,
      average_last_3: average && { value: round1(average.value), sprints: average.n },
      summary:
        `${finished.length} finished sprints: ${finished.map((e) => round1(e.value)).join(', ') || 'none'} ${unit}` +
        (average ? `; average of the last ${average.n}: ${round1(average.value)}` : '') +
        (running ? `; ${running.name} so far: ${round1(running.value)}.` : '.'),
    };
  },
};

/** The work item a forecast is asked for (`item`), or undefined for the whole backlog; a ToolError if unknown. */
function forecastScope(ctx: Context, args: Args): ItemScope | undefined {
  if (args.item === undefined) return undefined;
  const id = args.item;
  if (typeof id !== 'number' || !Number.isInteger(id))
    throw new ToolError('item must be a work item id (a whole number).');
  const it = ctx.byId.get(id);
  if (!it) {
    throw new ToolError(
      `Work item ${id} is not in the data of ${ctx.doc.project.name} (not fetched, hidden by the profile, or another project).`,
    );
  }
  return { id, label: `${it.item_type} #${id} ${it.title}`, state: it.state, category: it.state_category };
}

/** A team's outcome in a whole-project forecast: its own sprint and its last day. */
function teamOutcome(t: TeamForecast, k: number | null): object | null {
  const f = k === null ? undefined : t.future[k - 1];
  return k === null || !f
    ? null
    : { after_sprints: k, sprint: f.name, ends: localDay(lastDay(f.end)), extrapolated: f.extrapolated };
}

const getForecast: Tool = {
  name: 'get_forecast',
  description:
    'Full burndown and forecast as in the Pace panel: remaining story points of the whole backlog at the start of ' +
    'each of the last finished sprints and now, then a Monte Carlo forecast over their velocities (fixed seed, so ' +
    `the same data gives the same answer): the sprint and date by which it is 50% and 85% likely done. With item: ` +
    'the same for one epic or feature, counting the open cards with points below it, at the whole team velocity ' +
    `(other work competes for it, so the dates are the earliest realistic ones; see notes). ${PACE_NOTE}`,
  inputSchema: paceSchema({
    item: z
      .number()
      .int()
      .optional()
      .describe('A work item id (an epic, a feature): forecast it instead of the whole backlog.'),
  }),
  charts: (ctx, args) => ({
    charts: [forecastChart(forecastScope(ctx, args))],
    input: pointsArg(ctx, args),
    workingOnly: false,
  }),
  async run(ctx, args, env) {
    const scope = forecastScope(ctx, args);
    const input = pointsArg(ctx, args);
    const plan = forecastPlan(input);
    const why = forecastPrecheck(input, plan);
    if (why) return { note: why, summary: why };
    const off = pointsOff(ctx);
    if (off) return { note: off, summary: off };
    const history = await env.history({ instants: plan.boundaries.map((b) => b.instant), iteration: null });
    const d = scope ? forecastItem(input, plan, history, scope) : forecastFrom(input, plan, history);
    if ('note' in d) return { ...(scope ? { item: scope.id } : {}), note: d.note, summary: d.note };
    const { sim } = d;
    const outcome = (k: number | null): object | null => {
      const f = k === null ? undefined : d.future[k - 1];
      return k === null || !f
        ? null
        : { after_sprints: k, sprint: f.name, ends: localDay(lastDay(f.end)), extrapolated: f.extrapolated };
    };
    return {
      ...(scope ? { item: scope.id, item_label: scope.label, item_state: scope.state, notes: d.notes } : {}),
      unit: 'points',
      remaining: d.points.map((p) => ({
        at: p.b.label,
        date: localDay(p.b.at),
        remaining: round1(p.remaining),
      })),
      left: round1(forecastNow(d).left),
      velocities: d.sample.map((v) => ({ sprint: v.name, done: round1(v.value) })),
      ...(sim
        ? {
            runs: sim.runs,
            // Each team's own seed with the teams (`teams[].seed`).
            ...(d.teams ? {} : { seed: teamSeed(input.team) }),
            done_50: outcome(sim.done50),
            done_85: outcome(sim.done85),
            forecast: sim.bands.slice(1).map((b, i) => {
              const f = d.future[i];
              return {
                sprint: f?.name ?? '',
                ends: localDay(lastDay(forecastEnd(d, i + 1))),
                median: Math.round(b.mid),
                low: Math.round(b.low),
                high: Math.round(b.high),
                done_share: Math.round((sim.doneBy[i + 1] ?? 0) * 100) / 100,
                ...(f?.extrapolated ? { extrapolated: true } : {}),
              };
            }),
            sprint_length_days: d.lengthDays,
          }
        : { forecast: null }),
      ...(d.teams
        ? {
            by_date: true,
            teams: d.teams.map((t) => ({
              team: t.team,
              left: round1(t.left),
              sprints_sampled: t.sample,
              seed: teamSeed(t.team),
              done_50: teamOutcome(t, t.sim?.done50 ?? null),
              done_85: teamOutcome(t, t.sim?.done85 ?? null),
            })),
            notes: d.notes,
          }
        : {}),
      warnings: d.warnings,
      summary: forecastSentence(d),
    };
  },
};

const getCycleTime: Tool = {
  name: 'get_cycle_time',
  description:
    `Cycle time (time to finish): finished items of the last ${CYCLE_WINDOW} sprints with their cycle time ` +
    `(activated to closed), its ${CYCLE_PERCENT}th percentile and median (with ${MIN_FINISHED} finished items or more); ` +
    `the trend: the ${CYCLE_PERCENT}th percentile against the ${CYCLE_WINDOW} sprints before (about the same within ` +
    `${TREND_TOLERANCE * 100}% or a day, else faster or slower); and the outliers: items over ${OUTLIER_FACTOR} times the ` +
    `${CYCLE_PERCENT}th percentile. In working days with a team calendar, else in days. The critical path estimates with the median. The image is a summary card (the app has no cycle time view). ` +
    REFRESH_NOTE,
  inputSchema: paceSchema({ limit: limitProp('items per list', 50) }),
  charts: (ctx, args) => ({ charts: [cycleCard], input: paceArg(ctx, args), workingOnly: false }),
  run(ctx, args) {
    const limit = int(args, 'limit', 50);
    const input = paceArg(ctx, args);
    const unit = `${cycleUnit(input.calendar)}s`;
    const missing = missingFields(input.profile, false);
    if (missing.length > 0) {
      const off = `Needs ${missing.join(' and ')} in the profile.`;
      return { unit, cycle_time: { off }, summary: off };
    }
    const noClosed = missingFields(input.profile, true).length > 0;
    if (noClosed) {
      const off = 'Needs a closed date field in the profile.';
      return {
        unit,
        window: { sprints: CYCLE_WINDOW },
        percentile: CYCLE_PERCENT,
        cycle_time: { off },
        summary: off,
      };
    }
    const t = timeToFinish(input);
    const finished = capped(
      [...t.finished].sort((a, b) => b.closed - a.closed),
      limit,
    );
    const item = (f: FinishedItem): object => ({ ...brief(f.item), closed: localDay(f.closed), days: round1(f.days) });
    const outliers = capped(t.outliers, limit);
    return {
      unit,
      window: { from: t.from, to: t.to, sprints: CYCLE_WINDOW },
      percentile: CYCLE_PERCENT,
      cycle_time: {
        count: t.finished.length,
        min_count: MIN_FINISHED,
        percentile_days: t.p === null ? null : round1(t.p),
        median_days: t.median === null ? null : round1(t.median),
        items: finished.items.map(item),
        more: finished.more,
        skipped_without_dates: t.skippedFinished,
      },
      trend: t.trend && {
        direction: t.trend.direction,
        before: {
          from: t.trend.from,
          to: t.trend.to,
          sprints: t.trend.sprints,
          percentile_days: round1(t.trend.before),
        },
        percentile_days: round1(t.trend.now),
        rule: `about the same within ${TREND_TOLERANCE * 100}% of before or 1 day, whichever is more`,
      },
      outliers: {
        rule: `over ${OUTLIER_FACTOR} times the ${CYCLE_PERCENT}th percentile`,
        items: outliers.items.map(item),
        more: outliers.more,
      },
      summary:
        `${plural(t.finished.length, 'finished item')} from ${t.from} to ${t.to}. ` +
        timeToFinishSentence(t, cycleUnit(input.calendar)),
    };
  },
};

const getCriticalPath: Tool = {
  name: 'get_critical_path',
  description:
    'Critical path as in the Pace panel: the longest chain of open, linked items of a sprint (most story points), ' +
    "each item's estimate in days (the team's median cycle time; without one, by the pace of recent sprints), the " +
    `days left in the sprint, and a verdict: on track, at risk or late. ${REFRESH_NOTE}`,
  inputSchema: paceSchema({}),
  charts: (ctx, args) => ({ charts: [criticalPathChart], input: paceArg(ctx, args), workingOnly: false }),
  run(ctx, args) {
    const input = paceArg(ctx, args);
    const cp = criticalPath(input);
    if ('note' in cp) return { sprint: sprintOf(input), note: cp.note, summary: cp.note };
    return {
      sprint: sprintOf(input),
      chain: cp.chain.map((it, k) => ({
        ...brief(it),
        points: it.points,
        ...(cp.inDays ? { estimate_days: round1(cp.estimate[k] ?? 0) } : {}),
        ...(cp.late.has(it.id) ? { target_passed: true } : {}),
      })),
      points: round1(cp.points),
      basis: cp.inDays ? 'median cycle time' : 'pace',
      unit: cp.unit,
      estimate: round1(cp.total),
      sprint_days: cp.length,
      days_left: cp.left,
      ...(cp.median ? { median_cycle_time: round1(cp.median.days) } : {}),
      ...(cp.inDays
        ? {}
        : { pace_per_day: round1(cp.perDay), capacity: round1(cp.capacity), pace_sprints: cp.sprintsUsed }),
      verdict: cp.verdict,
      reason: cp.reason,
      summary: `${cp.label}: ${cp.reason}.`,
    };
  },
};

const exportTable: Tool = {
  name: 'export_table',
  description:
    'The Table view as CSV text (RFC 4180, CRLF): one row per card with the same columns and order as the Table ' +
    'view, in its default order. Filters as the page has them. Returns the CSV itself, nothing is written to a ' +
    `file. ${REFRESH_NOTE}`,
  inputSchema: schema({
    query: optStr('Text in the title, or an id ("#123" or "123"). Empty: every card.'),
    status: z.enum(['all', 'open', 'done']).optional().describe('Cards to keep (default all).'),
    ready_only: optBool('Only open cards with no open predecessor (default false).'),
    priority: z.number().int().optional().describe('Only cards with this priority.'),
    bom: optBool('Start the CSV with a UTF-8 byte order mark, for Excel (default false).'),
  }),
  run(ctx, args) {
    const filters = {
      ...noFilters,
      query: str(args, 'query') ?? '',
      status: (str(args, 'status') ?? 'all') as 'all' | 'open' | 'done',
      readyOnly: bool(args, 'ready_only', false),
      priority: args.priority === undefined || args.priority === null ? null : int(args, 'priority', 0, -1e9, 1e9),
    };
    const rows = sortRows(tableRows(ctx.model, ctx.links), null).filter((r) =>
      matchesFilters(r.item, filters, ctx.ready.has(r.item.id)),
    );
    const csv = toCsv(tableToCsvTable(tableColumns(ctx.model, ctx.doc.profile), rows), {
      bom: bool(args, 'bom', false),
    });
    return { rows: rows.length, csv };
  },
  text: (result) => (result as { csv: string }).csv,
};

export const TOOLS: readonly Tool[] = [
  getProjectSummary,
  getRollup,
  getWaves,
  getBlockers,
  getAttention,
  getDependencyChain,
  getSprintReview,
  getSprintBurndown,
  getCumulativeFlow,
  getVelocity,
  getForecast,
  getCycleTime,
  getCriticalPath,
  searchItems,
  getItem,
  exportTable,
];

/** Runs a tool on a snapshot. Adds where the data comes from to every answer. */
export async function runTool(tool: Tool, doc: SnapshotDoc, args: Args, env: ToolEnv = NO_HISTORY): Promise<object> {
  const ctx = buildContext(doc, levelOptions(doc.profile, args));
  const result = (await tool.run(ctx, args, env)) as object;
  const level = (i: number): string | null => doc.profile.levels[i]?.name ?? null;
  return {
    project: { id: doc.project.id, name: doc.project.name },
    fetched_at: new Date(doc.fetched_at * 1000).toISOString(),
    refreshed: doc.refreshed,
    as_of: ctx.asOf,
    levels: { group: level(ctx.model.groupLevel), card: level(ctx.model.cardLevel) },
    ...result,
  };
}

/** A PNG image as an MCP content item. */
export interface ImageContent {
  type: 'image';
  data: string;
  mimeType: 'image/png';
}

/**
 * The images of a pace tool's charts when `image` is true, drawn by the Pace panel's own chart code
 * with the same data (`env.history` answers each request once per call). None for other tools.
 */
export async function toolImages(tool: Tool, doc: SnapshotDoc, args: Args, env: ToolEnv): Promise<ImageContent[]> {
  if (!tool.charts || !bool(args, 'image', false)) return [];
  const theme = (str(args, 'theme') ?? 'light') as Theme;
  if (theme !== 'light' && theme !== 'dark') throw new ToolError('theme must be light or dark.');
  const width = int(args, 'width', WIDTH.default, 1, 100_000);
  const ctx = buildContext(doc, levelOptions(doc.profile, args));
  const { charts, input, workingOnly, overlays } = tool.charts(ctx, args);
  const sprint = input.model.columns[input.sprint]?.name ?? '';
  const pace: PaceContext = {
    // The whole project's teams, as the page's view has them (`src/views/context.ts`): the forecast and
    // velocity charts then run each team at its own pace, as the JSON answer and the hub do.
    view: { ...ctx, profile: input.profile, calendar: input.calendar, forecastTeams: input.teams, team: input.team },
    sprint: input.sprint,
    usePoints: input.usePoints,
    visible: input.visible,
    selectSprint: () => undefined,
    actions: { select: () => undefined, openItem: () => undefined },
    history: (req) => env.history(req).catch((e: unknown) => ({ code: 'unexpected', message: String(e) }) as const),
  };
  const subtitle = `${doc.project.name} · ${sprint} · as of ${ctx.asOf.slice(0, 10)}`;
  const jobs = charts.map((chart) => ({ chart, ctx: pace, workingOnly, overlays, subtitle }));
  const pngs = await renderCharts(jobs, width, theme);
  return pngs.map((p) => ({ type: 'image', data: Buffer.from(p.data).toString('base64'), mimeType: 'image/png' }));
}
