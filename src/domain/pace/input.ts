/**
 * What the pace calculations (`domain/pace/`) read: the pure part of the Sprint view's context.
 * The Pace panel's charts build it from their `PaceContext`; the MCP server from a snapshot.
 */
import type { Profile } from '../../api/generated/Profile';
import type { TeamCalendar } from '../../api/generated/TeamCalendar';
import type { MapModel } from '../mapModel';
import type { Links } from '../workspace';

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
}
