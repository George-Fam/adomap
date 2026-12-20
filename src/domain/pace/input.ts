/**
 * What the pace calculations (`domain/pace/`) read: the pure part of the Sprint view's context.
 * The Pace panel's charts build it from their `PaceContext`; the MCP server from a snapshot.
 */
import type { HistoryItem } from '../../api/generated/HistoryItem';
import type { Profile } from '../../api/generated/Profile';
import type { TeamCalendar } from '../../api/generated/TeamCalendar';
import type { MapModel } from '../mapModel';
import type { Links } from '../workspace';
import type { ForecastTeams } from './teamPace';

export interface PaceInput {
  /** The workspace's model: its columns are the sprints, its groups' cells the cards. */
  model: MapModel;
  profile: Profile;
  /** Direct predecessors and successors between cards. */
  links: Links;
  /** The reference time ("now", "current sprint"), ISO 8601. */
  asOf: string;
  /** The team's working days; null: every day counts. */
  calendar: TeamCalendar | null;
  /** The selected sprint: an index into `model.columns`. */
  sprint: number;
  /** Story points when the profile names a points field, else item counts. */
  usePoints: boolean;
  /** The cards the Sprint view's filters show. */
  visible: (id: number) => boolean;
  /**
   * The whole project's teams (`forecastTeams`): the forecast then runs each team at its own pace.
   * Absent for a team, and for a snapshot without them: the forecast uses `model.columns`.
   */
  teams?: ForecastTeams;
  /**
   * The named team of a team's snapshot (`snapshotTeam`): the forecast seeds its simulation by it
   * (`teamSeed`), as the whole project seeds that team's. Absent for the whole project.
   */
  team?: string;
}

/**
 * Whether a history item counts in the pace charts drawn from history (burndown, cumulative flow,
 * scope, per-day, usual sprint): an item of the card level (its type at that instant is one of the
 * level's), as the tiles, the velocity and the forecast count cards, that the Sprint view's filters show.
 */
export function countsIn(
  input: Pick<PaceInput, 'model' | 'profile' | 'visible'>,
): (it: Pick<HistoryItem, 'id' | 'item_type'>) => boolean {
  const types = new Set(input.profile.levels[input.model.cardLevel]?.types ?? []);
  return (it) => types.has(it.item_type) && input.visible(it.id);
}
