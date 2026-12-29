import { z } from 'zod';
import type { WorkItem } from '../../src/api/generated/WorkItem';
import { toCsv, tableToCsvTable } from '../../src/domain/export/csv';
import { historicalOrder } from '../../src/domain/mapModel';
import { AVERAGE_METHOD_LABEL, SIMULATION_METHOD_LABEL, lastDay } from '../../src/domain/pace/forecast';
import { shownSprint } from '../../src/domain/currentSprint';
import { isCurrent } from '../../src/domain/sprints';
import { countedLevel, levelItems, levelName, pointTotals } from '../../src/domain/pace/points';
import { cardWorkFinder, countedGroups, countedOf, type CardWork } from '../../src/domain/pace/progress';
import { tableColumns, tableRows } from '../../src/domain/tableModel';
import {
  chain,
  daysSince,
  isBlocked,
  isDone,
  matchesFilters,
  noFilters,
  tally,
  openEdges,
} from '../../src/domain/workspace';
import { lateCheck } from '../../src/domain/due';
import { ageOf } from '../../src/views/blockers/model';
import {
  borrowText,
  columnLookup,
  columnRanks,
  descendantsOf,
  forecast,
  summarize,
  teamsForecast,
  type Forecast,
  type TeamsForecast,
  type Summary,
} from '../../src/views/rollup/model';
import { sortRows } from '../../src/views/table/rows';
import { linkedIds } from '../../src/views/waves/layout';
import { scheduleWaves, type WaveCapUnit } from '../../src/views/waves/schedule';
import {
  REFRESH_NOTE,
  defineTool,
  findAnyItem,
  findItem,
  isReadyCard,
  itemId,
  limitProp,
  localDay,
  optBool,
  optStr,
  round1,
  schema,
  sprintOut,
} from './args';
import { ToolError } from './cli';
import {
  brief,
  capped,
  cardOf,
  columnName,
  lineage,
  linkDatesOut,
  ref,
  shownOf,
  targetOut,
  waitingOn,
  type Context,
} from './context';

const LINK_DATES_NOTE =
  'link_dates compares the two items of each open link: needed_by is the start of the sprint the successor is in, or ' +
  'without one the earliest sprint with open work inside it (planned_item), ' +
  'and dependency_risk is true when the predecessor target is after it. days_after_needed_by is null when a date is ' +
  'missing: then nothing is known, which does not mean the link is on time. ';

function capArgs(args: { cap_unit?: WaveCapUnit; cap_limit?: number }): { unit: WaveCapUnit; capLimit: number } {
  const unit: WaveCapUnit = args.cap_unit ?? 'none';
  if (unit !== 'none' && args.cap_limit === undefined)
    throw new ToolError('cap_limit is required when cap_unit is set.');
  return { unit, capLimit: unit === 'none' ? 0 : (args.cap_limit ?? 0) };
}

const ROLLUP_FORECAST_NOTE =
  `Uses the ${AVERAGE_METHOD_LABEL} method: divides remaining work by the average done per finished sprint. ` +
  `Different dates from get_forecast (${SIMULATION_METHOD_LABEL}) are expected because the two methods differ.`;

function forecastOut(f: Forecast): object {
  return {
    method: AVERAGE_METHOD_LABEL,
    method_note: ROLLUP_FORECAST_NOTE,
    sprints_left: f.sprints,
    remaining: round1(f.remaining),
    left_out_items: f.leftOut,
    per_sprint: round1(f.perSprint),
    unit: f.unit,
  };
}

// `items` are those of the counted level; without points anywhere, `work` stands in for them.
function rollupForecastOut(ctx: Context, items: readonly WorkItem[]): object {
  const f = ctx.forecastTeams
    ? teamsForecast(items, ctx.forecastTeams, ctx.asOf, ctx.units)
    : forecast(items, ctx.model.columns, ctx.asOf, ctx.units);
  if (!f) return { forecast: null };
  if ('none' in f) return { forecast: null, no_forecast: f.none };
  return { forecast: 'parts' in f ? teamsForecastOut(f) : forecastOut(f) };
}

function teamsForecastOut(f: TeamsForecast): object {
  return {
    method: AVERAGE_METHOD_LABEL,
    method_note: ROLLUP_FORECAST_NOTE,
    by_date: true,
    done_by: localDay(lastDay(f.end)),
    extrapolated: f.extrapolated,
    remaining: round1(f.remaining),
    left_out_items: f.leftOut,
    unit: f.unit,
    teams: f.parts.map((p) => ({
      team: p.team,
      unit: p.unit,
      sprints_left: p.sprints,
      remaining: round1(p.remaining),
      per_sprint: round1(p.perSprint),
      done_by: localDay(lastDay(p.end)),
      extrapolated: p.extrapolated,
    })),
    at_another_team_pace: f.moved.map((m) => ({
      team: m.team,
      pace_of: f.lender,
      remaining: round1(m.remaining),
      why: `${borrowText(m, f.lender)}.`,
      ...(m.assumed > 0 && f.perItem !== null
        ? { items_without_points: m.assumed, points_counted_for_each: round1(f.perItem) }
        : {}),
    })),
    default_team: f.fallback,
  };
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

// Progress counts descendants (or the item itself if a leaf), while flags include the item and its descendants.
function rollupOf(ctx: Context, it: WorkItem): { summary: Summary; items: WorkItem[] } {
  const desc = descendantsOf(it.id, ctx.kids);
  const work = (desc.length > 0 ? desc : [it]).filter(ctx.isOwn);
  const subtree = [it, ...desc].filter(ctx.isOwn);
  const cols = ctx.model.columns;
  const counted = countedOf(ctx.doc.profile, ctx.units, subtree);
  return {
    summary: summarize(
      work,
      subtree,
      ctx.doc.profile,
      lateCheck(ctx.sprints, ctx.asOf),
      columnLookup(cols),
      columnRanks(cols),
      it,
      counted,
    ),
    items: ctx.units.level === null ? work : counted,
  };
}

export const getProjectSummary = defineTool({
  name: 'get_project_summary',
  description:
    'Overview of a project: profile, levels with progress, card totals (ready, blocked, late), dependencies ' +
    '(card_links for all pairs, open_card_links for pairs with a link still open, and cycles), the current sprint ' +
    `and a ${AVERAGE_METHOD_LABEL} forecast (remaining work divided by average done per finished sprint; ` +
    `different dates from get_forecast's ${SIMULATION_METHOD_LABEL} are expected). Points are those of one level, ` +
    `points_level, where most items have points. ${REFRESH_NOTE}`,
  inputSchema: schema({}),
  run(ctx) {
    const { profile, snapshot } = ctx.doc;
    const cols = ctx.model.columns;
    const cards = ctx.rows.map((r) => r.item);
    const own = snapshot.items.filter(ctx.isOwn);
    const ownCards = cards.filter(ctx.isOwn);
    const t = tally(ownCards);
    const { points, donePoints } = pointTotals(shownOf(ctx), own);
    const counted =
      ctx.units.level === null
        ? cards.map(cardWorkFinder(ctx.model, ctx.byId.values())).flatMap((w) => w.work.filter(ctx.isOwn))
        : levelItems(profile, own, ctx.units.level);
    const ownIds = new Set(ownCards.map((c) => c.id));
    const touchesOwn = (ids: readonly number[]): boolean => ids.some((id) => ownIds.has(id));
    return {
      profile: { name: profile.name, source: ctx.doc.profile_source },
      hierarchy: profile.levels.map((l) => {
        const lt = tally(own.filter((it) => l.types.includes(it.item_type)));
        return {
          name: l.name,
          types: l.types,
          done: lt.done,
          count: lt.count,
          in_progress: lt.inProgress,
        };
      }),
      items: own.length,
      cards: {
        count: t.count,
        done: t.done,
        in_progress: t.inProgress,
        ...(points > 0 ? { points, done_points: donePoints, points_level: levelName(profile, countedLevel(ctx)) } : {}),
        ready: ownCards.filter((c) => !isDone(c) && ctx.ready.has(c.id)).length,
      },
      blocked: own.filter((it) => !isDone(it) && isBlocked(it, profile)).length,
      late: own.filter(lateCheck(ctx.sprints, ctx.asOf)).length,
      dependencies: {
        card_links: ctx.model.edges.filter(touchesOwn).length,
        open_card_links: ctx.model.openLinks.filter((l) => touchesOwn(l.edge)).length,
        cycles: ctx.model.cycles.filter(touchesOwn).length,
      },
      current_sprint: sprintOut(cols.find((c, i) => i === shownSprint(ctx) && isCurrent(c, ctx.asOf))),
      ...rollupForecastOut(ctx, counted),
      warnings: snapshot.warnings,
    };
  },
});

export const getRollup = defineTool({
  name: 'get_rollup',
  description:
    'Progress rollup as in the Rollup view: per group (top level), done/total, points (of the one level where most items have points), blocked, open_dependencies, ' +
    `late, sprint span, and a ${AVERAGE_METHOD_LABEL} forecast (remaining work divided by average done per finished ` +
    `sprint; different dates from get_forecast's ${SIMULATION_METHOD_LABEL} are expected). On a group row, blocked, ` +
    'open_dependencies, and late count items below the group, not the group itself, except when the group has nothing ' +
    'below it (then it counts itself). Each group row also has itself_blocked, itself_open_dependency, and ' +
    'itself_late: true when the group item itself is blocked, an open external dependency, or late. With id: returns ' +
    'that item and each direct child; their counts include the item itself, and there are no itself_* fields. late ' +
    "means the target date has passed, or, without a target date, the item's sprint has ended. Done rows are left " +
    `out unless include_done. In a team scope, parent items of other teams keep their row, but no total or forecast ` +
    `counts them. ${REFRESH_NOTE}`,
  inputSchema: schema({
    id: z.number().int().optional().describe('Roll up this item and its direct children instead of the groups.'),
    include_done: optBool('Also list rows with nothing open (default false).'),
    limit: limitProp('rows', 50),
  }),
  run(ctx, args) {
    const includeDone = args.include_done ?? false;
    const limit = args.limit ?? 50;
    const cols = ctx.model.columns;
    const hasOpen = (s: Summary): boolean => s.tally.count > s.tally.done;
    if (args.id !== undefined) {
      const it = findItem(ctx, args.id);
      const own = rollupOf(ctx, it);
      const children = (ctx.kids.get(it.id) ?? [])
        .map((c) => ({ c, r: rollupOf(ctx, c) }))
        .filter(({ c, r }) => includeDone || !isDone(c) || hasOpen(r.summary));
      const list = capped(children, limit);
      return {
        item: brief(it),
        summary: summaryOut(ctx, own.summary),
        ...rollupForecastOut(ctx, own.items),
        children: list.items.map(({ c, r }) => ({ ...brief(c), ...summaryOut(ctx, r.summary) })),
        more_children: list.more,
      };
    }
    // Groups as the Rollup view computes them: the cards' work, or the group's own items when it has no card.
    const cardWork = cardWorkFinder(ctx.model, ctx.byId.values());
    const counted = countedGroups({ ...shownOf(ctx), visible: () => true }, ctx.byId.values());
    const rows = ctx.model.groups.map((g, i) => {
      const cards = g.cells.flat();
      const parts = cards.map(cardWork);
      const below = g.item ? descendantsOf(g.item.id, ctx.kids) : [];
      const alone = below.length > 0 ? below : g.item ? [g.item] : [];
      const own = (of: (w: CardWork) => WorkItem[]): WorkItem[] =>
        (cards.length > 0 ? parts.flatMap(of) : alone).filter(ctx.isOwn);
      const work = own((w) => w.work);
      const items = (counted?.[i] ?? work).filter(ctx.isOwn);
      const s = summarize(
        work,
        own((w) => w.subtree),
        ctx.doc.profile,
        lateCheck(ctx.sprints, ctx.asOf),
        columnLookup(cols),
        columnRanks(cols),
        g.item,
        counted ? items : [],
      );
      return { g, s, cards: cards.length, items };
    });
    const shown = rows.filter(({ g, s }) => includeDone || hasOpen(s) || (g.item !== null && !isDone(g.item)));
    const list = capped(shown, limit);
    return {
      groups: list.items.map(({ g, s, cards, items }) => ({
        group: g.item ? brief(g.item) : 'Ungrouped',
        cards,
        ...summaryOut(ctx, s),
        itself_blocked: s.ownBlocked,
        itself_open_dependency: s.ownDep,
        itself_late: s.ownLate,
        ...rollupForecastOut(ctx, items),
      })),
      more_groups: list.more,
      hidden_done_groups: rows.length - shown.length,
    };
  },
});

export const getWaves = defineTool({
  name: 'get_waves',
  description:
    'Dependency waves as in the Waves view. By default waves count open work only: wave 1 holds the open cards ' +
    'that can start now, a link stops delaying once either of its linked items is completed or removed, and a cycle ' +
    'is a loop of open links. waiting_on_in_done_cards lists open linked items inside already finished cards that ' +
    'still hold a card back. With include_done, done and removed cards are listed. Waves and cycles then follow the ' +
    'whole chain including finished work, so an open card that is ready can be in a later wave. Also returns ready ' +
    `cards, cycles, and an optional per-wave limit in cards or points that defers cards to later waves. ${REFRESH_NOTE}`,
  inputSchema: schema({
    cap_unit: z.enum(['none', 'cards', 'points']).optional().describe('Per-wave limit unit (default none).'),
    cap_limit: z.number().positive().optional().describe('Cards or points per wave, with cap_unit.'),
    include_done: optBool(
      'List done and removed cards and compute waves and cycles over the whole chain including finished work ' +
        '(default false).',
    ),
    include_unlinked: optBool(
      'Include cards with no dependency link at all (default false; they could start any time).',
    ),
    max_waves: limitProp('waves', 20),
    limit: limitProp('cards per wave', 50),
  }),
  precheck: (args) => void capArgs(args),
  run(ctx, args) {
    const { unit, capLimit } = capArgs(args);
    const includeDone = args.include_done ?? false;
    const maxWaves = args.max_waves ?? 20;
    const limit = args.limit ?? 50;
    const { edges } = ctx.model;
    if (ctx.model.waves === null) {
      return {
        waves: null,
        note: 'No dependency links between cards in this data. The profile decides which link types count as dependencies.',
      };
    }
    const { waves, cycles } = includeDone
      ? historicalOrder(ctx.model)
      : { waves: ctx.model.waves, cycles: ctx.model.cycles };
    // As the Waves view: with no link between two cards, every card is unlinked and shown.
    const includeUnlinked = args.include_unlinked ?? edges.length === 0;
    const cards = ctx.rows.map((r) => r.item);
    const items = new Map(cards.map((c) => [c.id, c]));
    const linked = linkedIds(edges);
    const sched = scheduleWaves({
      waves,
      edges: includeDone ? edges : openEdges(ctx.model),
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
    const behind = cards.filter((c) => !waves.has(c.id) && !inCycle.has(c.id) && (includeDone || !isDone(c)));
    const ready = cards.filter((c) => !isDone(c) && ctx.ready.has(c.id) && (includeUnlinked || linked.has(c.id)));
    return {
      waves: order.slice(0, maxWaves).map((w) => {
        const list = capped(byWave.get(w) ?? [], limit);
        return {
          wave: w + 1,
          open: (byWave.get(w) ?? []).filter((c) => !isDone(c)).length,
          items: list.items.map((c) => {
            const d = sched.deferred.get(c.id);
            const held = isDone(c) ? [] : waitingOn(ctx, c.id).filter((w) => 'in_done_card' in w);
            return {
              ...brief(c),
              ...(c.points !== null ? { points: c.points } : {}),
              ...(d !== undefined ? { ready_in_wave: d + 1 } : {}),
              ...(held.length > 0 ? { waiting_on_in_done_cards: held } : {}),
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
});

export const getDependencyChain = defineTool({
  name: 'get_dependency_chain',
  description:
    'Full upstream and downstream dependency chains of an item (satisfied links included), with direct predecessors ' +
    'and successors, wave, and parent lineage. Each upstream and downstream card has done (card state) and link_open ' +
    '(whether it connects through open links only). waiting_on lists what the card still waits on directly, with ' +
    `in_done_card when the open item sits inside a finished card. ${LINK_DATES_NOTE}${REFRESH_NOTE}`,
  inputSchema: schema({ id: itemId, limit: limitProp('items per direction', 100) }),
  run(ctx, args) {
    const it = findAnyItem(ctx, args.id);
    const limit = args.limit ?? 100;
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
    const open = chain(card, ctx.links.open);
    const out = (ids: Iterable<number>, still: ReadonlySet<number>): { items: object[]; more: number } => {
      const list = capped(
        [...ids].sort((a, b) => a - b),
        limit,
      );
      return {
        items: list.items.map((id) => {
          const x = ctx.byId.get(id);
          return { ...ref(ctx, id), done: x ? isDone(x) : null, link_open: still.has(id) };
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
      waiting_on: waitingOn(ctx, card),
      link_dates: linkDatesOut(ctx, card),
      upstream: out(c.upstream, open.upstream),
      downstream: out(c.downstream, open.downstream),
    };
  },
});

export const searchItems = defineTool({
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
    const query = args.query ?? '';
    const type = args.type?.toLowerCase();
    const state = args.state?.toLowerCase();
    const limit = args.limit ?? 25;
    const filters = {
      ...noFilters,
      query,
      status: (args.open_only ?? false) ? ('open' as const) : ('all' as const),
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
});

export const getItem = defineTool({
  name: 'get_item',
  description:
    'One work item: its fields (state, iteration, points, priority, dates, assignee, blocked reason), parent and ' +
    'children, dependency links, wave, readiness, and waiting_on (what its card still waits on, with in_done_card ' +
    'when an open item sits inside a finished card). target is the raw target date field; assessed_target is that ' +
    "field or else the end of the item's own sprint, with its source, or cannot_assess with the reason. " +
    `${LINK_DATES_NOTE}${REFRESH_NOTE}`,
  inputSchema: schema({ id: itemId }),
  run(ctx, args) {
    const it = findAnyItem(ctx, args.id);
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
      assessed_target: targetOut(ctx, it),
      late: lateCheck(ctx.sprints, ctx.asOf)(it),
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
      waiting_on: card === null ? [] : waitingOn(ctx, card),
      link_dates: linkDatesOut(ctx, it.id),
    };
  },
});

export const exportTable = defineTool({
  name: 'export_table',
  description:
    'The Table view as CSV text (RFC 4180, CRLF): one row per card with the same columns and order as the Table ' +
    'view, in its default order. Filters as the page has them. Returns the CSV itself, nothing is written to a ' +
    `file. ${REFRESH_NOTE}`,
  inputSchema: schema({
    query: optStr('Text in the title, or an id ("#123" or "123"). Empty: every card.'),
    status: z.enum(['all', 'open', 'done']).optional().describe('Cards to keep (default all).'),
    ready_only: optBool('Only open cards that no open link holds back (default false).'),
    priority: z.number().int().optional().describe('Only cards with this priority.'),
    bom: optBool('Start the CSV with a UTF-8 byte order mark, for Excel (default false).'),
  }),
  run(ctx, args) {
    const filters = {
      ...noFilters,
      query: args.query ?? '',
      status: args.status ?? 'all',
      readyOnly: args.ready_only ?? false,
      priority: args.priority ?? null,
    };
    const rows = sortRows(tableRows(ctx.model), null).filter((r) =>
      matchesFilters(r.item, filters, ctx.ready.has(r.item.id)),
    );
    const csv = toCsv(tableToCsvTable(tableColumns(ctx.model, ctx.doc.profile), rows), {
      bom: args.bom ?? false,
    });
    return { rows: rows.length, csv };
  },
  text: (result) => (result as { csv: string }).csv,
});
