import { unitWhy } from '../../src/domain/pace/teamUnit';
import { z } from 'zod';
import type { WorkItem } from '../../src/api/generated/WorkItem';
import { countedInput, countedLevel, levelName } from '../../src/domain/pace/points';
import type { MapColumn } from '../../src/domain/mapModel';
import {
  BUCKETS,
  classify,
  committed,
  recentAverage,
  sprintIndices,
  summarize as sprintSummarize,
  velocities,
  type Summary as SprintSummary,
} from '../../src/domain/sprintReview';
import { nextSprint, sprintSeries } from '../../src/domain/currentSprint';
import { waitingNow } from '../../src/domain/linkItems';
import { isFinished } from '../../src/domain/sprints';
import { isDone, tellsBlocked } from '../../src/domain/workspace';
import { attentionInput, runRules, type RuleKey } from '../../src/views/attention/model';
import { buildAttention } from '../../src/views/attention/rank';
import { blockedRows, dependencyRows, summary as blockerSummary } from '../../src/views/blockers/model';
import {
  NO_ITERATIONS,
  REFRESH_NOTE,
  cardsIn,
  defineTool,
  limitProp,
  optStr,
  pickSprint,
  round1,
  schema,
  sprintOut,
} from './args';
import { brief, capped, linkDatesOut, ref, shownOf, targetOut, waitingOn } from './context';

export const getBlockers = defineTool({
  name: 'get_blockers',
  description:
    'Blocked items (state or blocked flag), open external dependencies, and open cards waiting on open predecessors. ' +
    'holds_up is open_below plus (for cards) open downstream cards through open card links. waiting_on_it counts ' +
    'open items through open item links. Dependencies include waiting cards and late (past target date or sprint ' +
    'end); assessed_target gives the target with its source. open_predecessors sets in_done_card for open items ' +
    'inside finished cards; link_dates gives, per open link, needed_by (start of the sprint the waiting item is in), ' +
    `the predecessor target and dependency_risk (target after needed_by; null days mean a date is missing). ${REFRESH_NOTE}`,
  inputSchema: schema({ limit: limitProp('rows per list', 50) }),
  run(ctx, args) {
    const limit = args.limit ?? 50;
    const profile = ctx.doc.profile;
    const inp = {
      byId: ctx.byId,
      profile,
      links: ctx.links,
      sprints: ctx.sprints,
      openItemLinks: ctx.openItemLinks,
      asOf: ctx.asOf,
      cardIds: ctx.cardIds,
      isOwn: ctx.isOwn,
    };
    const haveBlocked = tellsBlocked(profile);
    const haveDeps = profile.dependency_types.length > 0;
    const blocked = haveBlocked ? blockedRows(inp) : [];
    const deps = haveDeps ? dependencyRows(inp) : { open: [], closed: [] };
    const waiting = ctx.rows
      .map((r) => r.item)
      .filter((c) => ctx.isOwn(c) && !isDone(c) && !ctx.ready.has(c.id))
      .map((c) => ({
        ...brief(c),
        open_predecessors: waitingOn(ctx, c.id),
      }));
    const b = capped(blocked, limit);
    const d = capped(deps.open, limit);
    const w = capped(waiting, limit);
    return {
      summary: blockerSummary(blocked, deps.open),
      blocked: haveBlocked
        ? {
            items: b.items.map((r) => ({
              ...brief(r.item),
              age_days: r.age,
              reason: r.item.blocked_reason,
              parent: r.parentTitle,
              holds_up: r.holdsUp,
              waiting_on_it: r.waiting.length,
              open_below: r.openBelow,
            })),
            more: b.more,
          }
        : { off: 'The profile has no blocked states and no blocked flag field.' },
      external_dependencies: haveDeps
        ? {
            open: d.items.map((r) => ({
              ...brief(r.item),
              age_days: r.age,
              late: r.late !== null,
              target: r.item.target,
              assessed_target: targetOut(ctx, r.item),
              owner: r.item.external_owner,
              parent: r.parentTitle,
              waiting: r.waitingCards.map(brief),
              waiting_on_it: r.waiting.length,
              affects: r.affects,
            })),
            more_open: d.more,
            closed: deps.closed.length,
          }
        : { off: 'The profile has no dependency types.' },
      waiting_on_predecessors: {
        items: w.items.map((c) => ({ ...c, link_dates: linkDatesOut(ctx, c.id, 'before') })),
        more: w.more,
      },
    };
  },
});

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
  'late',
  'blockedNoReason',
  'next',
  'nearlyDone',
] as const satisfies readonly RuleKey[];

export const getAttention = defineTool({
  name: 'get_attention',
  description:
    'Items that need attention, both as a ranked list and by rule. Without rules, returns to_review (each item ' +
    'once, with all reasons, ordered by waiting_on_it, then days_late, then days_without_change for work in ' +
    'progress), late_unknown (open items with no target date and no dated sprint), and all rules. With rules, ' +
    'returns only those rules, without to_review or late_unknown. Rules cover late (past target date, or sprint ' +
    'ended when no target date is set), nearlyDone (open items above the lowest level, at least 80% done), stale, ' +
    'notStarted, carryOver, doneLate, noEstimate (skips external dependencies and cards with points on work below them), noOwner, orphan, ' +
    'mismatch, lateTarget, blockedNoReason, and next. late overlaps carryOver and lateTarget, so adding rule ' +
    'counts double-counts items. Items snoozed in the app still appear here. A rule whose data the profile lacks ' +
    'says so in "off". to_review reasons also name a dependency risk: the date an item is needed by, and how many ' +
    `days later its target is, not for two items in one sprint without a target date. ${REFRESH_NOTE}`,
  inputSchema: schema({
    stale_days: z.number().int().min(1).max(3650).optional().describe('Days without change for "stale" (default 14).'),
    rules: z.array(z.enum(RULE_KEYS)).optional().describe('Only these rules (default all).'),
    limit: limitProp('hits per rule', 25),
  }),
  run(ctx, args) {
    const staleDays = args.stale_days ?? 14;
    const limit = args.limit ?? 25;
    const only = args.rules;
    const sources = { ...ctx, profile: ctx.doc.profile };
    const results = runRules(attentionInput(sources, staleDays));
    const toReview = (): object => {
      const { rows, undated } = buildAttention(sources, staleDays);
      const list = capped(rows, limit);
      return {
        to_review: {
          count: rows.length,
          items: list.items.map((row) => ({
            ...brief(row.item),
            waiting_on_it: row.waiting.length,
            days_late: row.late?.days ?? 0,
            days_without_change: row.unchanged,
            reasons: row.reasons.map((x) => x.text),
          })),
          more: list.more,
        },
        late_unknown: undated,
      };
    };
    return {
      ...(only === undefined ? toReview() : {}),
      rules: results
        .filter((r) => only === undefined || only.includes(r.key))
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
});

export const getSprintReview = defineTool({
  name: 'get_sprint_review',
  description:
    'Sprint review as in the Sprint view: committed vs done, done late, in progress, blocked or waiting on an open ' +
    'predecessor, not started, and removed (counts and points at counted_level, where most items have points), by ' +
    "group, the cards, and finished-sprint velocity against the plan. recent_average covers recent_average_team's " +
    `sprints. Default sprint: the current one, or the last started. ${REFRESH_NOTE}`,
  inputSchema: schema({
    sprint: optStr('Sprint name or iteration path (any case). Default: the current sprint.'),
    limit: limitProp('items', 100),
  }),
  run(ctx, args) {
    const { columns } = ctx.model;
    const profile = ctx.doc.profile;
    const limit = args.limit ?? 100;
    const sprints = sprintIndices(columns);
    const chosen = pickSprint(ctx, args.sprint);
    if (chosen === null) return { sprint: null, note: NO_ITERATIONS };
    const cur = chosen;
    const col = columns[cur] as MapColumn;
    const usePoints = ctx.units.unit === 'points';
    const amount = (a: { count: number; points: number }): object => (usePoints ? a : { count: a.count });
    const sumOut = (s: SprintSummary): object => ({
      committed: amount(committed(s)),
      ...Object.fromEntries(BUCKETS.map((b) => [b, amount(s[b])])),
    });
    const items = cardsIn(ctx, cur);
    // The amounts are those of the counted level, as in the Sprint view; the list holds the cards.
    const counted = countedInput({ ...shownOf(ctx), visible: () => true }, ctx.byId.values()).model.groups;
    const countedIn = (i: number): WorkItem[] => counted.flatMap((g) => g.cells[i] ?? []);
    const waiting = waitingNow(ctx.openItemLinks, profile);
    const perSprint = new Map(
      sprints.map((i) => [i, sprintSummarize(countedIn(i), columns[i]?.finish ?? null, profile, waiting)]),
    );
    const vel = velocities(columns, perSprint, ctx.asOf, cur, usePoints);
    const series = sprintSeries({ ...ctx, team: ctx.doc.project.team || undefined }, cur);
    const before = vel.filter((v) => v.index < cur && series.alike(v.index)).map((v) => v.value);
    const avg = recentAverage(before);
    const planned = (i: number): number => {
      const c = committed(perSprint.get(i) ?? sprintSummarize([], null, profile));
      return usePoints ? c.points : c.count;
    };
    const next = nextSprint(columns, cur, series);
    const list = capped(items, limit);
    return {
      sprint: { ...sprintOut(col), finished: isFinished(col, ctx.asOf) },
      unit: usePoints ? 'points' : 'items',
      unit_reason: unitWhy(ctx.units),
      counted_level: levelName(profile, countedLevel(ctx)),
      ...sumOut(perSprint.get(cur) ?? sprintSummarize(countedIn(cur), col.finish, profile, waiting)),
      by_group: counted
        .map((g) => ({ g, its: g.cells[cur] ?? [] }))
        .filter(({ its }) => its.length > 0)
        .map(({ g, its }) => ({
          group: g.item ? brief(g.item) : 'Ungrouped',
          ...sumOut(sprintSummarize(its, col.finish, profile, waiting)),
        })),
      items: list.items.map((it) => ({
        ...brief(it),
        bucket: classify(it, col.finish, profile, waiting),
        ...(usePoints && it.points !== null ? { points: it.points } : {}),
      })),
      more_items: list.more,
      velocity: vel.map((v) => ({ sprint: v.name, done: round1(v.value) })),
      recent_average: avg === null ? null : round1(avg),
      ...(series.teams.length > 0 ? { recent_average_team: series.teams.join(', ') } : {}),
      planned: round1(planned(cur)),
      ...(next !== null ? { next_sprint: { name: columns[next]?.name ?? '', planned: round1(planned(next)) } } : {}),
    };
  },
});
