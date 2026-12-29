import type { Dependency } from '../../api/generated/Dependency';
import type { Iteration } from '../../api/generated/Iteration';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { MapModel } from '../../domain/mapModel';
import {
  findConflicts,
  plannedConflict,
  type Conflict,
  type ConflictKind,
  type Planned,
} from '../../domain/roadmapConflicts';
import { DAY, columnEnd, columnStart, time } from '../../domain/sprints';
import { groupWorkFinder, type GroupWorkOf, type ShareScope } from '../../domain/pace/progress';
import type { PaceUnits } from '../../domain/pace/teamUnit';
import type { TimeOf } from '../../domain/teamAxis';
import { itemTeams, snapshotTeams } from '../../domain/teams';
import { byBacklog, childrenIndex, descendantsIn, isDone, openEdges } from '../../domain/workspace';
import { computeCard, conflictDays, plannedIn, type RoadmapCard } from './model';

const EXTRA_DAYS = 21;

export interface LaneSprint {
  name: string;
  path: string;
  start: number;
  end: number;
}

export interface Lane {
  team: string;
  index: number;
  other: boolean;
  sprints: LaneSprint[];
}

export interface LaneExtra {
  name: string;
  path: string | null;
  start: number;
  end: number;
}

export interface LaneCard {
  card: WorkItem;
  d: RoadmapCard;
  lane: Lane;
  alsoIn: string[];
  group: number;
  planned: Planned;
  from: number | null;
  to: number | null;
  open: boolean;
  waitsOn: number[];
  blocks: number[];
}

export interface LaneLink {
  pred: LaneCard;
  succ: LaneCard;
  open: boolean;
  conflict: ConflictKind | null;
  clash: boolean;
}

export interface LanesModel {
  lanes: Lane[];
  cards: LaneCard[];
  // Indexed by LaneCard.group (a null entry means no parent at the row level).
  // Null as a whole when rows and cards are the same level.
  groups: Array<WorkItem | null> | null;
  // In the order of the map's groups.
  workOf: GroupWorkOf;
  links: LaneLink[];
  // Between cards of one lane too, which `links` leaves out.
  conflicts: Conflict[];
  daysOf: (c: Conflict) => number | null;
  axis: { start: number; end: number };
  undated: boolean;
  extras: LaneExtra[];
  now: number;
}

// Tie-break: team holding the most work in its sprints, then smallest team (most specific scope), then selection order.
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

// Allow a shared boundary day because some sprints finish on the day the next starts.
export function sprintRows(sprints: readonly LaneSprint[]): { rows: Map<string, number>; count: number } {
  const ends: number[] = [];
  const rows = new Map<string, number>();
  for (const s of [...sprints].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const free = ends.findIndex((end) => end - DAY <= s.start);
    const row = free >= 0 ? free : ends.length;
    ends[row] = s.end;
    rows.set(s.path, row);
  }
  return { rows, count: ends.length };
}

export interface LaneSprints {
  byPath: Map<string, LaneSprint>;
  undated: Map<string, string>;
  timeOf: TimeOf;
}

export function laneSprints(snapshot: Snapshot): LaneSprints {
  const all = [...snapshot.iterations, ...snapshotTeams(snapshot).flatMap((t) => t.iterations)];
  const byPath = new Map<string, LaneSprint>();
  for (const it of all) {
    const s = dated(it);
    if (s && !byPath.has(s.path)) byPath.set(s.path, s);
  }
  const undated = new Map<string, string>();
  for (const it of all) if (!byPath.has(it.path) && !undated.has(it.path)) undated.set(it.path, it.name);
  return { byPath, undated, timeOf: (path) => byPath.get(path) ?? (undated.has(path) ? null : undefined) };
}

export function buildLanes(
  snapshot: Snapshot,
  model: MapModel,
  profile: Profile,
  asOf: string,
  wholeProject: boolean,
  units?: PaceUnits,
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

  const { byPath, undated, timeOf: known } = laneSprints(snapshot);
  // Undated iterations (such as a "Later" backlog) get fixed-width columns after the dated axis when used.
  // When no iteration has dates, the dated axis collapses to 0 so every used iteration becomes a shared column.
  const noDates = byPath.size === 0;
  const datedEnd = noDates ? 0 : Math.max(...[...byPath.values()].map((s) => s.end));
  const later = new Map<string, LaneSprint>();
  const place = (path: string): LaneSprint | undefined => {
    const dated = byPath.get(path);
    if (dated) return dated;
    const name = undated.get(path);
    if (name === undefined) return undefined;
    const known = later.get(path) ?? { name, path, start: NaN, end: NaN };
    later.set(path, known);
    return known;
  };
  const timeOf: TimeOf = (path) => {
    place(path);
    return known(path);
  };
  const sprintPaths = new Map(teams.map((t) => [t.team, new Set(t.iterations.map((i) => i.path))]));
  const size = new Map<string, number>(names.map((n) => [n, 0]));
  for (const it of snapshot.items) for (const t of itemTeams(it)) if (size.has(t)) size.set(t, (size.get(t) ?? 0) + 1);

  const byId = new Map(snapshot.items.map((it) => [it.id, it]));
  const kids = childrenIndex(byId.values());
  // The lanes show several teams, so the work of all of them counts.
  const scope: ShareScope = { profile, units, isOwn: () => true };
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
      // Side effect: ensure the card's own undated sprint gets a column even when plannedIn uses its descendants.
      place(card.iteration);
      const entry: LaneCard = {
        card,
        d: computeCard(card, kids, model.columns, scope),
        lane,
        alsoIn: candidates.filter((n) => n !== lane.team),
        group,
        planned: plannedIn(card, kids, timeOf),
        from: null,
        to: null,
        open: !isDone(card),
        waitsOn: [],
        blocks: [],
      };
      cards.push(entry);
    }
  });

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
  if (cards.some((c) => c.planned.paths.size === 0)) {
    extras.push({ name: 'Unplanned', path: null, start: at, end: at + EXTRA_DAYS * DAY });
  }
  for (const c of cards) {
    const spans = [...c.planned.paths].flatMap((path) => place(path) ?? []);
    if (spans.length === 0) continue;
    c.from = Math.min(...spans.map((s) => s.start));
    c.to = Math.max(...spans.map((s) => s.end));
  }

  const byCard = new Map(cards.map((c) => [c.card.id, c]));
  const links: LaneLink[] = [];
  const stillOpen = new Set(openEdges(model));
  for (const edge of model.edges) {
    const [p, q] = edge;
    const pred = byCard.get(p);
    const succ = byCard.get(q);
    if (!pred || !succ || pred.lane === succ.lane) continue;
    const open = stillOpen.has(edge);
    const conflict = open ? plannedConflict(pred.planned, succ.planned) : null;
    links.push({ pred, succ, open, conflict, clash: conflict !== null });
  }
  const planned = new Map(cards.map((c) => [c.card.id, c.planned]));
  const conflicts = findConflicts([...stillOpen], planned);
  const daysOf = (c: Conflict): number | null => conflictDays(c, planned, null);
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
  const axis = { start: Math.min(datedEnd, ...starts), end: ends.length ? Math.max(...ends) : datedEnd };
  const groups = model.groupLevel === model.cardLevel ? null : model.groups.map((g) => g.item);
  return {
    lanes,
    cards,
    groups,
    workOf: groupWorkFinder({ ...scope, model }, snapshot.items),
    links,
    conflicts,
    daysOf,
    axis,
    undated: noDates,
    extras,
    now: time(asOf) ?? Date.now(),
  };
}

// Infinity - Infinity is NaN, which is falsy: two cards without a sprint fall through to the backlog order.
export function byStart(a: Pick<LaneCard, 'card' | 'from'>, b: Pick<LaneCard, 'card' | 'from'>): number {
  return (a.from ?? Infinity) - (b.from ?? Infinity) || byBacklog(a.card, b.card);
}

export function laneGroups(
  cards: readonly LaneCard[],
  groups: ReadonlyArray<WorkItem | null>,
): Array<{ item: WorkItem | null; cards: LaneCard[] }> {
  const byGroup: LaneCard[][] = groups.map(() => []);
  for (const c of cards) byGroup[c.group]?.push(c);
  return groups.flatMap((item, i) => (byGroup[i]?.length ? [{ item, cards: byGroup[i] }] : []));
}

// Absent from snapshots cached before 0.7.
function outsideLinks(snapshot: Snapshot): Dependency[] {
  return snapshot.outside_dependencies ?? [];
}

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
