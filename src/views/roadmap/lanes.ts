import type { Dependency } from '../../api/generated/Dependency';
import type { Iteration } from '../../api/generated/Iteration';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { MapModel } from '../../domain/mapModel';
import { timeConflict, type ConflictKind } from '../../domain/roadmapConflicts';
import { columnEnd, columnStart, time } from '../../domain/sprints';
import { itemTeams, snapshotTeams } from '../../domain/teams';
import { childrenIndex, descendantsIn, isDone } from '../../domain/workspace';
import { computeCard, type RoadmapCard } from './model';

/** A sprint of a lane, with its dates as instants: `end` is the first instant after it. */
const DAY = 86_400_000;
/** The width of a Later or Unplanned column on the axis, in days. */
const EXTRA_DAYS = 21;

export interface LaneSprint {
  name: string;
  path: string;
  start: number;
  end: number;
}

/** A team's lane, or the "Other" lane of the whole project (items no selected team holds). */
export interface Lane {
  /** The team name; '' for the Other lane. */
  team: string;
  /** Position among the lanes, for the lane's colour. */
  index: number;
  other: boolean;
  /** The team's sprints with dates, in the server's order. None for the Other lane. */
  sprints: LaneSprint[];
}

/**
 * A column after the dated axis, shared by every lane: an iteration without dates (a backlog
 * "Later") or, with `path` null, "Unplanned". Its `start` and `end` are synthetic, after the axis.
 */
export interface LaneExtra {
  name: string;
  /** Iteration path; null for Unplanned. */
  path: string | null;
  start: number;
  end: number;
}

export interface LaneCard {
  card: WorkItem;
  d: RoadmapCard;
  lane: Lane;
  /** The other selected teams whose scope holds the card too. */
  alsoIn: string[];
  /** Index of the card's group (row level) in the model. */
  group: number;
  /** From the work's sprints (in any lane); null when nothing planned has dates. */
  from: number | null;
  to: number | null;
  /** First instant of the last sprint of its work; null with `to`. */
  lastFrom: number | null;
  open: boolean;
  /** Ids outside the selected teams (`Snapshot.outside_dependencies`) the card waits on, or holds up. */
  waitsOn: number[];
  blocks: number[];
}

export interface LaneLink {
  pred: LaneCard;
  succ: LaneCard;
  /** The planning conflict, by the Roadmap's rules (`timeConflict`); null when the plan respects it. */
  conflict: ConflictKind | null;
  /** `conflict` is not null. */
  clash: boolean;
}

export interface LanesModel {
  lanes: Lane[];
  cards: LaneCard[];
  /** Dependencies between cards of different lanes. */
  links: LaneLink[];
  /** The shared date axis: first and last instant. Null when nothing has dates. */
  axis: { start: number; end: number } | null;
  /** The Later and Unplanned columns after the axis, in order; only those a card sits in. */
  extras: LaneExtra[];
  now: number;
}

/**
 * The team that owns a card, among `candidates` (the selected teams whose scope holds it, in
 * selection order): the team whose sprints hold most of its work (`held`, items per team),
 * else the team with the fewest members (the most specific scope, `size`), else the first.
 * Null without candidates.
 */
export function owningTeam(
  candidates: readonly string[],
  held: ReadonlyMap<string, number>,
  size: ReadonlyMap<string, number>,
): string | null {
  let best: string | null = null;
  const key = (t: string): [number, number] => [-(held.get(t) ?? 0), size.get(t) ?? Infinity];
  for (const t of candidates) {
    if (best === null) {
      best = t;
      continue;
    }
    const [h, s] = key(t);
    const [bh, bs] = key(best);
    if (h < bh || (h === bh && s < bs)) best = t;
  }
  return best;
}

function dated(it: Iteration): LaneSprint | null {
  const start = columnStart(it);
  const end = columnEnd(it);
  return start !== null && end !== null && end > start ? { name: it.name, path: it.path, start, end } : null;
}

/**
 * The Roadmap's lanes (#153): one per team of the snapshot (`Snapshot.teams`, primary first),
 * plus "Other" for the whole project (`wholeProject`). Each card of `model` (built on every
 * fetched item) gets one owning lane (`owningTeam`); its bar runs from the first to the last
 * sprint of its work, looked up across every lane's sprints, on a shared date axis.
 */
export function buildLanes(
  snapshot: Snapshot,
  model: MapModel,
  profile: Profile,
  asOf: string,
  wholeProject: boolean,
): LanesModel {
  const teams = snapshotTeams(snapshot);
  const lanes: Lane[] = teams.map((t, index) => ({
    team: t.team,
    index,
    other: false,
    sprints: t.iterations.map(dated).filter((s): s is LaneSprint => s !== null),
  }));
  const other: Lane | null = wholeProject ? { team: '', index: lanes.length, other: true, sprints: [] } : null;
  if (other) lanes.push(other);
  const names = teams.map((t) => t.team);

  // Every known sprint by path, for the dates of any item's iteration.
  const byPath = new Map<string, LaneSprint>();
  for (const it of [...snapshot.iterations, ...teams.flatMap((t) => t.iterations)]) {
    const s = dated(it);
    if (s && !byPath.has(s.path)) byPath.set(s.path, s);
  }
  // Iterations without dates (a "Later" backlog iteration) get a column after the dated axis, when a card sits in one.
  const datedEnd = Math.max(...[...byPath.values()].map((s) => s.end));
  const later = new Map<string, LaneSprint>();
  const spansOf = new Map<LaneCard, LaneSprint[]>();
  const place = (path: string): LaneSprint | undefined => {
    const dated = byPath.get(path);
    if (dated) return dated;
    const name = undated.get(path);
    if (name === undefined || !Number.isFinite(datedEnd)) return undefined;
    const known = later.get(path) ?? { name, path, start: NaN, end: NaN };
    later.set(path, known);
    return known;
  };
  const undated = new Map<string, string>();
  for (const it of [...snapshot.iterations, ...teams.flatMap((t) => t.iterations)])
    if (!byPath.has(it.path) && !undated.has(it.path)) undated.set(it.path, it.name);
  const sprintPaths = new Map(teams.map((t) => [t.team, new Set(t.iterations.map((i) => i.path))]));
  const size = new Map<string, number>(names.map((n) => [n, 0]));
  for (const it of snapshot.items) for (const t of itemTeams(it)) if (size.has(t)) size.set(t, (size.get(t) ?? 0) + 1);

  const byId = new Map(snapshot.items.map((it) => [it.id, it]));
  const kids = childrenIndex(byId.values());
  const cards: LaneCard[] = [];
  model.groups.forEach((g, group) => {
    for (const card of g.cells.flat()) {
      const below = descendantsIn(card.id, kids);
      const work = (below.length > 0 ? below : [card]).filter((w) => w.state_category !== 'removed');
      let candidates = names.filter((n) => itemTeams(card).includes(n));
      // A card fetched only as context (no team of its own): the teams of its work.
      if (candidates.length === 0) candidates = names.filter((n) => below.some((w) => itemTeams(w).includes(n)));
      const held = new Map(
        candidates.map((n) => [n, work.filter((w) => sprintPaths.get(n)?.has(w.iteration)).length] as const),
      );
      const owner = owningTeam(candidates, held, size);
      const lane = (owner === null ? (other ?? lanes[0]) : lanes.find((l) => l.team === owner)) ?? lanes[0];
      if (!lane) continue;
      const spans = work.map((w) => place(w.iteration)).filter((x): x is LaneSprint => x !== undefined);
      if (spans.length === 0) {
        const own = place(card.iteration);
        if (own) spans.push(own);
      }
      const entry: LaneCard = {
        card,
        d: computeCard(card, kids, model.columns, profile, asOf),
        lane,
        alsoIn: candidates.filter((n) => n !== lane.team),
        group,
        from: null,
        to: null,
        lastFrom: null,
        open: !isDone(card),
        waitsOn: [],
        blocks: [],
      };
      cards.push(entry);
      spansOf.set(entry, spans);
    }
  });

  // Later columns follow the dated axis, in the server's order, then Unplanned when a card has no sprint.
  const extras: LaneExtra[] = [];
  let at = datedEnd;
  for (const path of undated.keys()) {
    const sprint = later.get(path);
    if (!sprint) continue;
    sprint.start = at;
    sprint.end = at + EXTRA_DAYS * DAY;
    at = sprint.end;
    extras.push({ name: sprint.name, path, start: sprint.start, end: sprint.end });
  }
  if (Number.isFinite(datedEnd) && cards.some((c) => (spansOf.get(c) ?? []).length === 0)) {
    extras.push({ name: 'Unplanned', path: null, start: at, end: at + EXTRA_DAYS * DAY });
  }
  for (const c of cards) {
    let lastFrom: number | null = null;
    for (const s of spansOf.get(c) ?? []) {
      c.from = c.from === null ? s.start : Math.min(c.from, s.start);
      if (c.to === null || s.end > c.to || (s.end === c.to && lastFrom !== null && s.start > lastFrom))
        lastFrom = s.start;
      c.to = c.to === null ? s.end : Math.max(c.to, s.end);
    }
    c.lastFrom = lastFrom;
  }

  const byCard = new Map(cards.map((c) => [c.card.id, c]));
  const links: LaneLink[] = [];
  for (const [p, q] of model.edges) {
    const pred = byCard.get(p);
    const succ = byCard.get(q);
    if (!pred || !succ || pred.lane === succ.lane) continue;
    const conflict = timeConflict(timeSpan(pred), timeSpan(succ), pred.open);
    links.push({ pred, succ, conflict, clash: conflict !== null });
  }
  for (const d of outsideLinks(snapshot)) {
    const inPred = byId.has(d.predecessor);
    const card = cardOf(inPred ? d.predecessor : d.successor, byId, byCard);
    if (!card) continue;
    const list = inPred ? card.blocks : card.waitsOn;
    const otherId = inPred ? d.successor : d.predecessor;
    if (!list.includes(otherId)) list.push(otherId);
  }

  const dates = (c: LaneCard): boolean => c.from !== null && c.to !== null && c.to <= datedEnd;
  const starts = [
    ...lanes.flatMap((l) => l.sprints.map((s) => s.start)),
    ...cards.filter(dates).flatMap((c) => c.from ?? []),
  ];
  const ends = [
    ...lanes.flatMap((l) => l.sprints.map((s) => s.end)),
    ...cards.filter(dates).flatMap((c) => c.to ?? []),
  ];
  const axis = starts.length && ends.length ? { start: Math.min(...starts), end: Math.max(...ends) } : null;
  return { lanes, cards, links, axis, extras, now: time(asOf) ?? Date.now() };
}

function timeSpan(c: LaneCard): { from: number; lastFrom: number; to: number } | null {
  return c.from === null || c.to === null || c.lastFrom === null
    ? null
    : { from: c.from, lastFrom: c.lastFrom, to: c.to };
}

/** `Snapshot.outside_dependencies`; absent from a snapshot cached before 0.7. */
function outsideLinks(snapshot: Snapshot): Dependency[] {
  return snapshot.outside_dependencies ?? [];
}

/** The card an item rolls up to: itself, or its nearest ancestor that is a card. */
function cardOf(id: number, byId: Map<number, WorkItem>, cards: Map<number, LaneCard>): LaneCard | null {
  const seen = new Set<number>();
  let cur = byId.get(id);
  while (cur && !seen.has(cur.id)) {
    const c = cards.get(cur.id);
    if (c) return c;
    seen.add(cur.id);
    cur = cur.parent === null ? undefined : byId.get(cur.parent);
  }
  return null;
}
