/**
 * The whole project's forecast at each team's own pace: which team owns a card, and each team's
 * part of the Sprint view's input (its own sprints, its own cards). The snapshot's forecast teams
 * (`Snapshot.forecast_teams`) come with a whole-project fetch only. No DOM.
 */
import type { Iteration } from '../../api/generated/Iteration';
import type { Snapshot } from '../../api/generated/Snapshot';
import { columnIndex, mapColumns, type MapModel } from '../mapModel';
import { currentIndex } from '../sprints';
import type { PaceInput } from './input';

/** The project's teams as the forecasts read them. */
export interface ForecastTeams {
  /** The default team: it owns the cards no single other team owns. */
  fallback: string;
  /** Every team with its sprints, in the server's order. */
  teams: { team: string; iterations: Iteration[] }[];
  /**
   * Item id -> the team that owns it: the one team whose query returned it, the default team left
   * aside (its area is often the whole project). Absent: the default team (several teams or none).
   */
  owner: Map<number, string>;
}

/**
 * The forecast teams of a whole-project snapshot, or null: a team's snapshot, one cached before
 * they existed, or no default team among them. Then the forecasts run as before, on `iterations`.
 */
export function forecastTeams(snapshot: Snapshot): ForecastTeams | null {
  const fallback = snapshot.default_team ?? null;
  const list = snapshot.forecast_teams ?? [];
  if (fallback === null || !list.some((t) => t.team === fallback)) return null;
  const matches = new Map<number, string[]>();
  for (const t of list) {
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

/**
 * The named team of a team's snapshot (its primary team, `Snapshot.teams[0]`), or undefined: the
 * whole project (it has `forecastTeams`, or no named team) and a snapshot cached without teams.
 */
export function snapshotTeam(snapshot: Snapshot): string | undefined {
  if (forecastTeams(snapshot)) return undefined;
  const team = snapshot.teams?.[0]?.team.trim() ?? '';
  return team === '' ? undefined : team;
}

/**
 * `input` as `team` sees it: the team's sprints as the columns and, in one group, the cards `owns`
 * gives it (a card of another team's sprint falls in Unplanned, as on its board). The current sprint
 * is the team's.
 */
export function teamInput(
  input: PaceInput,
  iterations: readonly Iteration[],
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
  return { ...input, model, sprint: Math.max(0, currentIndex(columns, input.asOf)), teams: undefined };
}
