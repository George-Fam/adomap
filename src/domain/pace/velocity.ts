/** The velocity chart's numbers (Pace panel), from the Sprint view's own model. */
import { columnIndex, mapColumns } from '../mapModel';
import { columnEnd, columnStart, currentIndex, isCurrent, localDayStart } from '../sprints';
import { recentAverage, sprintIndices, summarize, velocities, type Summary } from '../sprintReview';
import type { PaceInput } from './input';
import { teamInput } from './teamPace';

/** How many finished sprints the chart shows at most. */
export const VELOCITY_SPRINTS = 8;

export interface VelocityEntry {
  index: number;
  name: string;
  value: number;
  /** The running sprint, done so far. */
  running: boolean;
  /** The sprint's finish date (ISO), set by `teamVelocities`: the whole-project chart places it by that date. */
  finish?: string | null;
}

export interface VelocityData {
  entries: VelocityEntry[];
  /** Mean of the last 3 sprints finished before the selected one, as the Sprint view's plan line computes it. */
  average: { value: number; n: number } | null;
}

/** Each sprint's summary, over the cards the Sprint view's filters show. */
export function sprintSummaries(input: PaceInput): Map<number, Summary> {
  const { model, profile } = input;
  const perSprint = new Map<number, Summary>();
  for (const i of sprintIndices(model.columns)) {
    const items = model.groups.flatMap((g) => g.cells[i] ?? []).filter((it) => input.visible(it.id));
    perSprint.set(i, summarize(items, model.columns[i]?.finish ?? null, profile));
  }
  return perSprint;
}

/** The finished sprints (last `last`) and the running one, in column order. */
export function velocityData(input: PaceInput, last = VELOCITY_SPRINTS): VelocityData {
  const { model, asOf } = input;
  const perSprint = sprintSummaries(input);
  const all = velocities(model.columns, perSprint, asOf, input.sprint, input.usePoints);
  const before = all.filter((v) => v.index < input.sprint).map((v) => v.value);
  const value = recentAverage(before);
  const average = value === null ? null : { value, n: Math.min(3, before.length) };
  const done = all.slice(-last).map((v): VelocityEntry => ({ ...v, running: false }));
  const now = currentIndex(model.columns, asOf);
  const col = model.columns[now];
  if (col?.path != null && !done.some((d) => d.index === now)) {
    const d = perSprint.get(now)?.done;
    done.push({ index: now, name: col.name, value: d ? (input.usePoints ? d.points : d.count) : 0, running: true });
  }
  return { entries: done, average };
}

/** One team's velocity in a whole-project snapshot: its own sprints, its own cards. */
export interface TeamVelocity {
  team: string;
  /** The project's default team. */
  isDefault: boolean;
  /** As `velocityData`, the entries' `index` an index into `input.model.columns` (-1: not there). */
  data: VelocityData;
}

/**
 * The velocity of each team of the whole project (`input.teams`): its points done in each of its own
 * sprints, over the cards it owns (`ForecastTeams.owner`, the default team for the rest). The default
 * team first, then the others that own a card, in the server's order. Null without the teams (a named
 * team, an older cache): the chart is then `velocityData`'s.
 */
export function teamVelocities(input: PaceInput, last = VELOCITY_SPRINTS): TeamVelocity[] | null {
  const ft = input.teams;
  if (!ft) return null;
  const owner = (id: number): string => ft.owner.get(id) ?? ft.fallback;
  const at = columnIndex(input.model.columns);
  const out: TeamVelocity[] = [];
  for (const t of ft.teams) {
    const isDefault = t.team === ft.fallback;
    const own = teamInput(input, t.iterations, (id) => owner(id) === t.team);
    if (!isDefault && !own.model.groups.some((g) => g.cells.some((c) => c.length > 0))) continue;
    const data = velocityData(own, last);
    const entries = data.entries.map((e) => {
      const col = own.model.columns[e.index];
      return { ...e, index: at.get(col?.path ?? '') ?? -1, finish: col?.finish ?? null };
    });
    out.push({ team: t.team, isDefault, data: { ...data, entries } });
  }
  return out.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
}

/** One sprint of the default team's axis in the "All teams" velocity: the teams' points done placed on it. */
export interface AllTeamsEntry extends VelocityEntry {
  /** Each team's part, those with a sprint placed here. */
  parts: { team: string; value: number }[];
}

export interface AllTeamsVelocity {
  /** The default team, whose sprints are the axis. */
  team: string;
  entries: AllTeamsEntry[];
  /** As `VelocityData.average`, over the axis' finished sprints. */
  average: { value: number; n: number } | null;
}

/**
 * Every team's points done on the default team's sprints (the axis of the full burndown and of the
 * whole-project Roadmap): a team sprint goes to the default-team sprint whose dates contain its finish
 * date, else to the nearest one. A sprint nobody's sprint falls in is not listed, so a team with its
 * own sprint dates adds no empty one. Null without a default team sprint with dates or any sprint.
 */
export function allTeamsVelocity(
  input: PaceInput,
  teams: readonly TeamVelocity[],
  last = VELOCITY_SPRINTS,
): AllTeamsVelocity | null {
  const ft = input.teams;
  const own = ft?.teams.find((t) => t.team === ft.fallback)?.iterations ?? [];
  const cols = mapColumns([...own]).filter((c) => c.path !== null && columnStart(c) !== null && columnEnd(c) !== null);
  if (!ft || cols.length === 0) return null;
  const at = columnIndex(input.model.columns);
  const buckets = new Map<number, AllTeamsEntry>();
  for (const t of teams) {
    for (const e of t.data.entries) {
      const fin = localDayStart(e.finish);
      if (fin === null) continue;
      let best = 0;
      let gap = Infinity;
      cols.forEach((c, i) => {
        const s = columnStart(c) ?? 0;
        const end = columnEnd(c) ?? 0;
        const d = fin >= s && fin < end ? 0 : fin < s ? s - fin : fin - end + 1;
        if (d < gap) {
          gap = d;
          best = i;
        }
      });
      const col = cols[best];
      if (!col) continue;
      const b = buckets.get(best) ?? {
        index: at.get(col.path ?? '') ?? -1,
        name: col.name,
        value: 0,
        running: false,
        finish: col.finish,
        parts: [],
      };
      b.value += e.value;
      b.running ||= e.running;
      const part = b.parts.find((p) => p.team === t.team);
      if (part) part.value += e.value;
      else b.parts.push({ team: t.team, value: e.value });
      buckets.set(best, b);
    }
  }
  const all = [...buckets]
    .sort(([a], [b]) => a - b)
    .map(([i, b]) => {
      const col = cols[i];
      return { ...b, running: b.running || (col !== undefined && isCurrent(col, input.asOf)) };
    });
  const finished = all.filter((e) => !e.running);
  const entries = [...finished.slice(-last), ...all.filter((e) => e.running)];
  if (entries.length === 0) return null;
  const before = finished.filter((e) => e.index < input.sprint).map((e) => e.value);
  const value = recentAverage(before);
  return { team: ft.fallback, entries, average: value === null ? null : { value, n: Math.min(3, before.length) } };
}
