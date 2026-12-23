import { z } from 'zod';
import { burndownDays, burndownPlan, burndownSeries, burndownTotal } from '../../src/domain/pace/burndown';
import { criticalPath } from '../../src/domain/pace/criticalPath';
import { cumulativeFlowSeries, flowTotal, flowWip } from '../../src/domain/pace/cumulativeFlow';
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
import {
  AVERAGE_METHOD_LABEL,
  SIMULATION_METHOD_LABEL,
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
} from '../../src/domain/pace/forecast';
import { countsIn, type PaceInput } from '../../src/domain/pace/input';
import { busiestDay, perDayFlow } from '../../src/domain/pace/perDay';
import { pointedInput, pointsLevel } from '../../src/domain/pace/points';
import { scopeSentence, scopeSeries, scopeSums, type ScopeCard } from '../../src/domain/pace/scope';
import { plural } from '../../src/domain/pace/stats';
import { unitOfTeam, unitWhy, whyText } from '../../src/domain/pace/teamUnit';
import { snapshotTeam } from '../../src/domain/pace/teamPace';
import {
  USUAL_TOLERANCE,
  sprintStart,
  usualFrom,
  usualPlan,
  usualSentence,
  type Usual,
} from '../../src/domain/pace/usual';
import { inUnit, noPoints, unitOf, unitWords } from '../../src/domain/pace/unit';
import {
  allTeamsVelocity,
  noPointedItems,
  teamVelocities,
  velocityData,
  VELOCITY_SPRINTS,
  type VelocityEntry,
} from '../../src/domain/pace/velocity';
import { burndown } from '../../src/views/sprint/pace/burndown';
import { criticalPath as criticalPathChart } from '../../src/views/sprint/pace/critical-path';
import { cumulativeFlow } from '../../src/views/sprint/pace/cumulative-flow';
import { forecastChart } from '../../src/views/sprint/pace/forecast';
import { velocity } from '../../src/views/sprint/pace/velocity';
import {
  NO_ITERATIONS,
  REFRESH_NOTE,
  defineTool,
  findItem,
  limitProp,
  localDay,
  paceSchema,
  pickSprint,
  round1,
  sprintOut,
} from './args';
import { ToolError } from './cli';
import { brief, capped, type Context } from './context';
import { cycleCardSvg } from './cycle-card';

const PACE_NOTE =
  'Numbers of the Pace panel of the Sprint view, computed as the app computes them. Reads the history of the ' +
  'project through adomap-cli: past instants from the app cache, the others (always "now") from the server, read-only.';

const NO_POINTS_NOTE = 'No item in this sprint has points. Pass unit "count" for a burndown by item count.';

// Neither chart has a unit choice, so these point nowhere; flow checks the selected sprint, velocity checks the sprints it charts (the last finished ones, up to `last`, and the running one).
const NO_POINTS_FLOW_NOTE = 'No item in this sprint has points, so there is nothing to chart.';
const NO_POINTS_VELOCITY_NOTE = 'No item in the sprints charted has points, so there is nothing to chart.';

const WORKING_DAYS_NOTE =
  'Showing working days only has no effect here: there is no team calendar, or no non-working days in this sprint.';

const SIMULATION_FORECAST_NOTE =
  `Uses the ${SIMULATION_METHOD_LABEL} method: simulates over past sprint velocities and reports the dates 50% ` +
  `and 85% likely done. Different dates from get_rollup and get_project_summary (${AVERAGE_METHOD_LABEL}) are ` +
  'expected because the two methods differ.';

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
    teams: ctx.forecastTeams,
    team: snapshotTeam(doc.snapshot),
    units: ctx.units,
  };
}

// The current sprint, and any later one that is running too.
function runningOut(entries: readonly VelocityEntry[]): object {
  const [first, ...more] = entries
    .filter((e) => e.running)
    .map((e) => ({ sprint: e.name, done_so_far: round1(e.value) }));
  return { running: first ?? null, ...(more.length > 0 ? { also_running: more } : {}) };
}

// Report the unit used by the forecast; omit the reason when it describes a different team unit.
function teamUnitOut(ctx: Context, team: string, used = unitOfTeam(ctx.units, team)): object {
  const { teams, types } = ctx.units;
  const own = teams.find((t) => t.team === team) ?? (types === null ? teams[0] : undefined);
  return { unit: unitWords(used).long, ...(own?.unit === used ? { unit_reason: whyText(own) } : {}) };
}

function pointsOff(ctx: Context): string | null {
  if (ctx.units.unit === 'count') return null;
  const at = pointsLevel(ctx.doc.profile, ctx.model, ctx.byId.values());
  // Points below the cards: the points tools count there (`pointsArg`).
  if (at.kind === 'here' || at.level > ctx.model.cardLevel) return null;
  return `${at.note} Try again with card_level "${ctx.doc.profile.levels[at.level]?.name ?? ''}".`;
}

function paceArg(ctx: Context, sprint?: string): PaceInput {
  const chosen = pickSprint(ctx, sprint);
  if (chosen === null) throw new ToolError(NO_ITERATIONS);
  return paceOf(ctx, chosen);
}

function pointsArg(ctx: Context, sprint?: string): PaceInput {
  return pointedInput(paceArg(ctx, sprint), ctx.byId.values());
}

function sprintOf(input: PaceInput): object | null {
  return sprintOut(input.model.columns[input.sprint]);
}

function usualOut(
  usual: Usual,
  points: readonly { x: number; label: string; day: Date | null }[],
  start: number,
  noun: 'points' | 'items',
): object {
  if ('note' in usual) return { note: usual.note };
  const pct = (share: number): number => round1(share * 100);
  return {
    sprints: usual.curves.map((c) => ({ sprint: c.name, [`start_${noun}`]: round1(c.start) })),
    band: 'median and range (min to max) of the sprints, at the same share of the sprint elapsed',
    days: points.map((p) => {
      const b = usual.band[p.x];
      return {
        day: p.day ? localDay(p.day.getTime()) : null,
        label: p.label,
        elapsed_pct: pct(b?.f ?? 0),
        left_pct: { median: pct(b?.median ?? 0), low: pct(b?.low ?? 0), high: pct(b?.high ?? 0) },
        [noun]: {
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

function forecastOutcome(
  future: readonly { name: string; end: number; extrapolated: boolean }[],
  k: number | null,
): object | null {
  const f = k === null ? undefined : future[k - 1];
  return k === null || !f
    ? null
    : { after_sprints: k, sprint: f.name, ends: localDay(lastDay(f.end)), extrapolated: f.extrapolated };
}

function forecastScope(ctx: Context, item?: number): ItemScope | undefined {
  if (item === undefined) return undefined;
  const it = findItem(ctx, item);
  return { id: item, label: `${it.item_type} #${item} ${it.title}`, state: it.state, category: it.state_category };
}

export const getSprintBurndown = defineTool({
  name: 'get_sprint_burndown',
  description:
    'Sprint burndown as in the Pace panel: open points or items in the team unit at the start of the sprint and at the end of each day, ' +
    'split into ready, in progress and blocked or waiting (blocked state, or an open predecessor), against the ideal ' +
    'line; non-working days of the team, and what each day completed, added or newly blocked; and the usual sprint: ' +
    'the median and range of the last finished sprints (up to 6) at the same share of the sprint elapsed, with a status ' +
    'line (behind, ahead of or on the usual pace: within 10 percentage points of the median); the work ' +
    'completed and added each day; and the scope: the total work of the sprint (open and completed) at each point, ' +
    'with the cards added, removed (moved out of the sprint or set to a removed state) and re-estimated since the ' +
    'point before (a re-estimate counts by its difference, apart from added and removed). ' +
    'days_mode "working" leaves the non-working days out of the axis. ' +
    'Returns unit; unit_reason explains the team choice and is omitted with an explicit unit. When cards have no points and a lower level has points, both units measure items at that lower level. Otherwise, both measure the cards at card_level. Count gives each measured item 1 in both JSON (unit "items", start_items and usual items fields, no ' +
    're-estimates) and image, and works without points or when points are above card_level. The JSON is always ' +
    'complete. The image ' +
    'draws the essentials (the three layers, the ideal line, non-working days) and, with `overlays`, any of: ' +
    '"usual" (the usual sprint\'s line), "scope" (the scope line and its markers), "per_day" (the per-day bars). ' +
    PACE_NOTE,
  inputSchema: paceSchema({
    days_mode: z
      .enum(['all', 'working'])
      .optional()
      .describe('"all" (default): every day; "working": the team\'s working days only.'),
    unit: z
      .enum(['points', 'count'])
      .optional()
      .describe(
        'Omit to use the team unit. "points": story points; "count": each measured item counts as 1, estimated or not. Both units measure cards at card_level, or items at a lower level with points when the cards have none. Applies to JSON and image. An explicit unit omits unit_reason.',
      ),
    overlays: z
      .array(z.enum(['usual', 'scope', 'per_day']))
      .optional()
      .describe('What the image draws besides the essentials (default none, as in the app). The JSON is not affected.'),
  }),
  charts: (ctx, args) => ({
    charts: [burndown],
    input: pointsArg(ctx, args.sprint),
    workingOnly: args.days_mode === 'working',
    overlays: [...new Set(args.overlays ?? [])],
    unit: args.unit,
  }),
  async run(ctx, args, env) {
    const mode = args.days_mode ?? 'all';
    const input = pointsArg(ctx, args.sprint);
    const unit = args.unit ?? unitOf(input);
    const why = args.unit ? {} : { unit_reason: unitWhy(ctx.units) };
    const noun = unit === 'count' ? 'items' : 'points';
    const { word } = unitWords(unit);
    const plan = burndownPlan(input, unit);
    if ('note' in plan) return { sprint: sprintOf(input), note: plan.note, summary: plan.note };
    const off = unit === 'points' ? pointsOff(ctx) : null;
    if (off) return { sprint: sprintOf(input), note: off, summary: off };
    const history = await env.history(plan.request);
    const snaps = inUnit(history.snapshots, unit);
    const days = burndownDays(input.calendar, plan.bounds, mode === 'working');
    const counts = countsIn(input);
    const points = burndownSeries(plan, snaps, input.profile, counts, days);
    const start = points[0] ? burndownTotal(points[0]) : 0;
    const sources = usualPlan(input, unit);
    const past = await Promise.all(
      sources.map((src) =>
        env.history(src.plan.request).then(
          (r) => inUnit(r.snapshots, unit),
          () => null,
        ),
      ),
    );
    const usual = usualFrom(input, sources, past, points, days.only, sprintStart(plan, snaps, input.profile, counts));
    const flow = perDayFlow(points);
    const scope = scopeSeries(plan, snaps, counts, points);
    const scopeLine = scopeSentence(scope, unit);
    const busiest = busiestDay(flow);
    const addedTotal = flow.reduce((a, d) => a + (d.added ?? 0), 0);
    const ids = (list: readonly { id: number }[]): number[] => list.map((m) => m.id);
    const reached = points.filter((p) => p.remaining !== null);
    const last = reached.at(-1);
    const sprint = input.model.columns[input.sprint]?.name ?? '';
    const blocked = last?.remaining?.blocked ?? 0;
    const notes = [
      ...(mode === 'working' && !days.only ? [WORKING_DAYS_NOTE] : []),
      ...(unit === 'points' && noPoints(history.snapshots, counts) ? [NO_POINTS_NOTE] : []),
    ];
    return {
      sprint: sprintOf(input),
      unit: noun,
      ...why,
      days_mode: days.only ? 'working' : 'all',
      ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
      team_calendar: input.calendar !== null,
      [`start_${noun}`]: round1(start),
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
      usual: usualOut(usual, points, 'note' in usual ? start : usual.start, noun),
      scope: scope.map((sp) => {
        const p = points[sp.x];
        const d = scopeSums(sp);
        const cards = (list: readonly ScopeCard[]) =>
          list.map((c) => ({
            id: c.id,
            ...(unit === 'points' ? { points: round1(c.points) } : {}),
            ...(c.why ? { why: c.why } : {}),
          }));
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
          ? `${sprint}: ${round1(burndownTotal(last))} of ${round1(start)} ${word(round1(start))} left at ${last.label === 'Start' ? 'the start' : `the end of ${last.label}${last.sofar ? ', so far' : ''}`} ` +
            `(ideal ${round1(start * last.ideal)}), ${round1(blocked)} blocked or waiting; ${reached.length - 1} of ${points.length - 1} ${days.only ? 'working ' : ''}days reached.`
          : `${sprint}: no history for this sprint yet.`) +
        ('note' in usual ? ` ${usual.note}` : usual.status ? ` ${usualSentence(usual.status)}` : '') +
        (last && last.x > 0
          ? ` Per day: ${busiest ? `most ${noun} completed on ${points[busiest.x]?.label ?? ''} (${round1(busiest.completed ?? 0)})` : `no ${noun} completed yet`}` +
            `, ${round1(addedTotal)} ${word(round1(addedTotal))} added after the start.`
          : '') +
        (scopeLine ? ` ${scopeLine}` : ''),
    };
  },
});

export const getCumulativeFlow = defineTool({
  name: 'get_cumulative_flow',
  description:
    'Cumulative flow as in the Pace panel: points or items in the team unit by state category (completed, resolved, in ' +
    'progress, not started) at the start of the sprint and at the end of each day, the same days and snapshots as ' +
    'the burndown; work in progress (in progress plus resolved) and its trend. Removed items are left out. Returns unit and unit_reason. ' +
    `days_mode "working" leaves the non-working days out of the axis. ${PACE_NOTE}`,
  inputSchema: paceSchema({
    days_mode: z
      .enum(['all', 'working'])
      .optional()
      .describe('"all" (default): every day; "working": the team\'s working days only.'),
  }),
  charts: (ctx, args) => ({
    charts: [cumulativeFlow],
    input: pointsArg(ctx, args.sprint),
    workingOnly: args.days_mode === 'working',
  }),
  async run(ctx, args, env) {
    const mode = args.days_mode ?? 'all';
    const input = pointsArg(ctx, args.sprint);
    const unit = unitOf(input);
    const { word, long: noun } = unitWords(unit);
    const plan = burndownPlan(input, unit, 'Cumulative flow');
    if ('note' in plan) return { sprint: sprintOf(input), note: plan.note, summary: plan.note };
    const off = pointsOff(ctx);
    if (off) return { sprint: sprintOf(input), note: off, summary: off };
    const history = await env.history(plan.request);
    const snaps = inUnit(history.snapshots, unit);
    if (noPoints(snaps, countsIn(input))) {
      return { sprint: sprintOf(input), unit: 'points', note: NO_POINTS_FLOW_NOTE, summary: NO_POINTS_FLOW_NOTE };
    }
    const days = burndownDays(input.calendar, plan.bounds, mode === 'working');
    const points = cumulativeFlowSeries(plan, snaps, countsIn(input), days);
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
      unit: noun,
      unit_reason: unitWhy(ctx.units),
      days_mode: days.only ? 'working' : 'all',
      ...(mode === 'working' && !days.only ? { note: WORKING_DAYS_NOTE } : {}),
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
          ? `${sprint}: ${round1(flowTotal(last.flow))} ${word(round1(flowTotal(last.flow)))} at ${at(last)}: ${round1(last.flow.completed)} completed, ` +
            `${round1(last.flow.resolved)} resolved, ${round1(last.flow.in_progress)} in progress, ${round1(last.flow.proposed)} not started. ` +
            `Work in progress ${trend}: ${round1(from)} ${word(round1(from))} at ${at(reached[0] ?? { label: 'Start' })}, ${round1(to)} at the last point` +
            (peak > 0 && peakAt ? `, peak ${round1(peak)} at ${at(peakAt)}.` : '.')
          : `${sprint}: no history for this sprint yet.`,
    };
  },
});

export const getVelocity = defineTool({
  name: 'get_velocity',
  description:
    'Velocity as in the Pace panel: points or items in the team unit done in each of the last ' +
    'finished sprints, the running sprint so far, and the average of the last 3 sprints finished before the ' +
    "selected one (the Sprint view's plan line). For the whole project with its teams, as the chart: all_teams (every " +
    "team's work in the project unit on the default team's sprints) first, then teams (each in its own unit and sprints). Returns unit and unit_reason overall and per team. " +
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
  charts: (ctx, args) => ({ charts: [velocity], input: pointsArg(ctx, args.sprint), workingOnly: false }),
  run(ctx, args) {
    const last = args.last ?? VELOCITY_SPRINTS;
    const input = pointsArg(ctx, args.sprint);
    const off = pointsOff(ctx);
    if (off) return { selected_sprint: input.model.columns[input.sprint]?.name ?? null, note: off, summary: off };
    if (unitOf(input) === 'points' && noPointedItems(input, last)) {
      const sprint = input.model.columns[input.sprint]?.name ?? null;
      return {
        selected_sprint: sprint,
        unit: 'points',
        note: NO_POINTS_VELOCITY_NOTE,
        summary: NO_POINTS_VELOCITY_NOTE,
      };
    }
    const unit = unitWords(unitOf(input)).long;
    const unit_reason = unitWhy(ctx.units);
    // Multi-team snapshots split velocity by team because mixing all project iterations in one list conflates different teams' sprints.
    const teams = teamVelocities(input, last);
    if (teams && teams.length > 0) {
      const all = allTeamsVelocity(input, last);
      const allFinished = all?.entries.filter((e) => !e.running) ?? [];
      const allRunning = all?.entries.find((e) => e.running);
      const perTeam = teams.map((t) => {
        return {
          team: t.team,
          default: t.isDefault,
          ...teamUnitOut(ctx, t.team),
          sprints: t.data.entries.filter((e) => !e.running).map((e) => ({ sprint: e.name, done: round1(e.value) })),
          ...runningOut(t.data.entries),
          average_last_3: t.data.average && { value: round1(t.data.average.value), sprints: t.data.average.n },
        };
      });
      const teamLine = perTeam
        .map((t) => `${t.team}${t.average_last_3 ? ` ${t.average_last_3.value}` : ' no average'}`)
        .join(', ');
      return {
        selected_sprint: input.model.columns[input.sprint]?.name ?? null,
        unit,
        unit_reason,
        all_teams: all && {
          on_sprints_of: all.team,
          sprints: allFinished.map((e) => ({
            sprint: e.name,
            done: round1(e.value),
            by_team: e.parts.map((p) => ({ team: p.team, done: round1(p.value) })),
          })),
          ...runningOut(all.entries),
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
      unit_reason,
      sprints: finished.map((e) => ({ sprint: e.name, done: round1(e.value) })),
      ...runningOut(entries),
      average_last_3: average && { value: round1(average.value), sprints: average.n },
      summary:
        `${finished.length} finished sprints: ${finished.map((e) => round1(e.value)).join(', ') || 'none'} ${unit}` +
        (average ? `; average of the last ${average.n}: ${round1(average.value)}` : '') +
        (running ? `; ${running.name} so far: ${round1(running.value)}.` : '.'),
    };
  },
});

export const getForecast = defineTool({
  name: 'get_forecast',
  description:
    `Full burndown and ${SIMULATION_METHOD_LABEL} forecast as in the Pace panel: remaining points or items in the team unit for the whole ` +
    'backlog at the start of each of the last finished sprints and now, then a Monte Carlo simulation over their ' +
    'velocities (fixed seed, so the same data gives the same answer): the sprint and date by which it is 50% and ' +
    `85% likely done. Different dates from get_rollup and get_project_summary (${AVERAGE_METHOD_LABEL}) are expected ` +
    'because the two methods differ. Returns unit and, when it matches the chosen unit, unit_reason. In teams, unit is the unit used by the forecast; unit_reason is omitted when it differs from the team unit. velocities_unit is the default team unit used for velocities and can differ from unit. left_out_items counts open items without points that the dates leave out. Teams combine by date, never adding points and items. With item: the same for one epic or feature, counting open work ' +
    'below it in the team unit, at the whole team velocity (other work competes for it, so the dates are the earliest ' +
    `realistic ones; see notes). ${PACE_NOTE}`,
  inputSchema: paceSchema({
    item: z
      .number()
      .int()
      .optional()
      .describe('A work item id (an epic, a feature): forecast it instead of the whole backlog.'),
  }),
  charts: (ctx, args) => ({
    charts: [forecastChart(forecastScope(ctx, args.item))],
    input: pointsArg(ctx, args.sprint),
    workingOnly: false,
  }),
  async run(ctx, args, env) {
    const scope = forecastScope(ctx, args.item);
    const input = pointsArg(ctx, args.sprint);
    const plan = forecastPlan(input);
    const why = forecastPrecheck(plan);
    if (why) return { note: why, summary: why };
    const off = pointsOff(ctx);
    if (off) return { note: off, summary: off };
    const history = await env.history({ instants: plan.boundaries.map((b) => b.instant), iteration: null });
    const d = scope ? forecastItem(input, plan, history, scope) : forecastFrom(input, plan, history);
    if ('note' in d) return { ...(scope ? { item: scope.id } : {}), note: d.note, summary: d.note };
    const { sim } = d;
    return {
      ...(scope ? { item: scope.id, item_label: scope.label, item_state: scope.state } : {}),
      method: SIMULATION_METHOD_LABEL,
      method_note: SIMULATION_FORECAST_NOTE,
      unit: unitWords(d.unit).long,
      ...(d.unit === ctx.units.unit ? { unit_reason: unitWhy(ctx.units) } : {}),
      remaining: d.points.map((p) => ({
        at: p.b.label,
        date: localDay(p.b.at),
        remaining: round1(p.remaining),
      })),
      left: round1(forecastNow(d).left),
      left_out_items: d.leftOut,
      velocities_unit: unitWords(d.sprintsOf ? unitOfTeam(ctx.units, d.sprintsOf) : d.unit).long,
      velocities: d.sample.map((v) => ({ sprint: v.name, done: round1(v.value) })),
      ...(sim
        ? {
            runs: sim.runs,
            // Each team's own seed with the teams (`teams[].seed`).
            ...(d.teams ? {} : { seed: teamSeed(input.team) }),
            done_50: forecastOutcome(d.future, sim.done50),
            done_85: forecastOutcome(d.future, sim.done85),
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
              ...teamUnitOut(ctx, t.team, t.unit),
              left: round1(t.left),
              sprints_sampled: t.sample,
              seed: teamSeed(t.team),
              done_50: forecastOutcome(t.future, t.sim?.done50 ?? null),
              done_85: forecastOutcome(t.future, t.sim?.done85 ?? null),
            })),
          }
        : {}),
      ...(d.teams || d.notes.length > 0 ? { notes: d.notes } : {}),
      warnings: d.warnings,
      summary: forecastSentence(d),
    };
  },
});

export const getCycleTime = defineTool({
  name: 'get_cycle_time',
  description:
    `Cycle time (time to finish): finished items of the last ${CYCLE_WINDOW} sprints with their cycle time ` +
    `(activated to closed), its ${CYCLE_PERCENT}th percentile and median (with ${MIN_FINISHED} finished items or more); ` +
    `the trend: the ${CYCLE_PERCENT}th percentile against the ${CYCLE_WINDOW} sprints before (about the same within ` +
    `${TREND_TOLERANCE * 100}% or a day, else faster or slower); and the outliers: items over ${OUTLIER_FACTOR} times the ` +
    `${CYCLE_PERCENT}th percentile. In working days with a team calendar, else in days. The critical path estimates with the median. The image is a summary card (the app has no cycle time view). ` +
    REFRESH_NOTE,
  inputSchema: paceSchema({ limit: limitProp('items per list', 50) }),
  image: (ctx, args) => {
    const input = paceArg(ctx, args.sprint);
    return { input, svg: (subtitle, width, theme) => cycleCardSvg(input, subtitle, width, theme) };
  },
  run(ctx, args) {
    const limit = args.limit ?? 50;
    const input = paceArg(ctx, args.sprint);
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
        rule: `about the same within ${TREND_TOLERANCE * 100}% of the previous period or 1 day, whichever is more`,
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
});

export const getCriticalPath = defineTool({
  name: 'get_critical_path',
  description:
    'Critical path as in the Pace panel: the longest chain of open, linked items of a sprint (most points or items in the team unit), ' +
    "each item's estimate in days (the team's median cycle time; without one, by the pace of recent sprints), the " +
    `days left in the sprint, and a verdict: on track, at risk or late. Returns unit_reason only when estimating by pace. In count, items replaces the points field. ${REFRESH_NOTE}`,
  inputSchema: paceSchema({}),
  charts: (ctx, args) => ({ charts: [criticalPathChart], input: paceArg(ctx, args.sprint), workingOnly: false }),
  run(ctx, args) {
    const input = paceArg(ctx, args.sprint);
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
      [unitWords(cp.measure).long]: round1(cp.points),
      basis: cp.inDays ? 'median cycle time' : 'pace',
      unit: cp.unit,
      estimate: round1(cp.total),
      sprint_days: cp.length,
      days_left: cp.left,
      ...(cp.median ? { median_cycle_time: round1(cp.median.days) } : {}),
      ...(cp.inDays
        ? {}
        : { pace_per_day: round1(cp.perDay), capacity: round1(cp.capacity), pace_sprints: cp.sprintsUsed }),
      ...(cp.inDays ? {} : { unit_reason: unitWhy(ctx.units) }),
      verdict: cp.verdict,
      reason: cp.reason,
      summary: `${cp.label}: ${cp.reason}.`,
    };
  },
});
