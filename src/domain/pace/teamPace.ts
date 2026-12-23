import type { Iteration } from '../../api/generated/Iteration';
import type { Snapshot } from '../../api/generated/Snapshot';
import { columnIndex, mapColumns, type MapModel } from '../mapModel';
import { currentIndex } from '../sprints';
import type { PaceInput } from './input';

export interface ForecastTeams {
  fallback: string;
  teams: { team: string; iterations: Iteration[] }[];
  owner: Map<number, string>;
}

export function forecastTeams(snapshot: Snapshot): ForecastTeams | null {
  const fallback = snapshot.default_team ?? null;
  const list = snapshot.forecast_teams ?? [];
  if (fallback === null || !list.some((t) => t.team === fallback)) return null;
  const matches = new Map<number, string[]>();
  for (const t of list) {
    // Skip the default team when assigning ownership because its area often covers the whole project.
    if (t.team === fallback) continue;
    for (const id of t.members ?? []) {
      const found = matches.get(id);
      if (found) found.push(t.team);
      else matches.set(id, [t.team]);
    }
  }
  const owner = new Map<number, string>();
  for (const [id, teams] of matches) {
    const only = teams.length === 1 ? teams[0] : undefined;
    if (only !== undefined) owner.set(id, only);
  }
  return { fallback, teams: list.map((t) => ({ team: t.team, iterations: t.iterations })), owner };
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
  return { ...input, model, sprint: Math.max(0, currentIndex(columns, input.asOf)), teams: undefined, team };
}
