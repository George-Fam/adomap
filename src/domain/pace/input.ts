import type { HistoryItem } from '../../api/generated/HistoryItem';
import type { Profile } from '../../api/generated/Profile';
import type { TeamCalendar } from '../../api/generated/TeamCalendar';
import type { MapModel } from '../mapModel';
import type { Links } from '../workspace';
import type { ForecastTeams } from './teamPace';

export interface PaceInput {
  model: MapModel;
  profile: Profile;
  links: Links;
  asOf: string;
  calendar: TeamCalendar | null;
  sprint: number;
  usePoints: boolean;
  visible: (id: number) => boolean;
  teams?: ForecastTeams;
  team?: string;
}

export function countsIn(
  input: Pick<PaceInput, 'model' | 'profile' | 'visible'>,
): (it: Pick<HistoryItem, 'id' | 'item_type'>) => boolean {
  const types = new Set(input.profile.levels[input.model.cardLevel]?.types ?? []);
  return (it) => types.has(it.item_type) && input.visible(it.id);
}
