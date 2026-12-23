import type { Iteration } from '../../api/generated/Iteration';
import type { Snapshot } from '../../api/generated/Snapshot';
import { columnIndex, mapColumns, type MapModel } from '../mapModel';
import { hasDates } from '../sprints';
import { shownSprint } from '../currentSprint';
import type { PaceInput } from './input';

export interface ForecastTeams {
  fallback: string;
  teams: { team: string; iterations: Iteration[] }[];
  // Items of the default team are not in it.
  owner: Map<number, string>;
}

export function forecastTeams(snapshot: Snapshot): ForecastTeams | null {
  const fallback = snapshot.default_team ?? null;
  const list = snapshot.forecast_teams ?? [];
  if (fallback === null || !list.some((t) => t.team === fallback)) return null;
  const areas = new Map<number, string[]>();
  const holders = new Map<string, Holders>();
  for (const t of list) {
    for (const s of t.iterations) {
      const known = holders.get(s.path);
      if (known) known.teams.push(t.team);
      else holders.set(s.path, { teams: [t.team], dated: hasDates(s) });
    }
    // The default team's area often covers the whole project, so it says nothing about who does the work.
    if (t.team === fallback) continue;
    for (const id of t.members ?? []) areas.set(id, [...(areas.get(id) ?? []), t.team]);
  }
  const owner = new Map<number, string>();
  for (const it of snapshot.items) {
    const team = ownerOf(areas.get(it.id) ?? [], holders.get(it.iteration), fallback);
    if (team !== fallback) owner.set(it.id, team);
  }
  return { fallback, teams: list.map((t) => ({ team: t.team, iterations: t.iterations })), owner };
}

interface Holders {
  teams: string[];
  dated: boolean;
}

// Work belongs to the team whose sprint it is in, because only that team's velocity can count it. The area decides
// between teams that share a sprint, and for work in no sprint; a sprint without dates is a list, not a plan.
function ownerOf(areas: readonly string[], sprint: Holders | undefined, fallback: string): string {
  const [area] = areas;
  const near = areas.filter((t) => sprint?.teams.includes(t));
  if (near.length === 1 && near[0]) return near[0];
  if (!sprint?.dated) return area !== undefined && areas.length === 1 ? area : fallback;
  return sprint.teams.includes(fallback) ? fallback : (near[0] ?? sprint.teams[0] ?? fallback);
}

export function snapshotTeam(snapshot: Snapshot): string | undefined {
  if (forecastTeams(snapshot)) return undefined;
  const team = snapshot.teams?.[0]?.team.trim() ?? '';
  return team === '' ? undefined : team;
}

export function teamInput(
  input: PaceInput,
  { team, iterations }: { team: string; iterations: readonly Iteration[] },
  owns: (id: number) => boolean,
): PaceInput {
  const columns = mapColumns([...iterations]);
  const at = columnIndex(columns);
  const unplanned = columns.length - 1;
  const cells: MapModel['groups'][number]['cells'] = columns.map(() => []);
  for (const g of input.model.groups) {
    for (const cell of g.cells) {
      for (const it of cell) if (owns(it.id)) cells[at.get(it.iteration) ?? unplanned]?.push(it);
    }
  }
  const model: MapModel = { ...input.model, columns, groups: [{ item: null, cells }] };
  return { ...input, model, sprint: shownSprint({ model, asOf: input.asOf }) ?? 0, teams: undefined, team };
}
