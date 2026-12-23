import type { Profile } from '../../api/generated/Profile';
import type { TeamCalendar } from '../../api/generated/TeamCalendar';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { MapModel } from '../mapModel';
import { currentIndex } from '../sprints';
import { descendantsIn, type Links } from '../workspace';
import {
  forecastNow,
  forecastSentence,
  forecastStepName,
  SIMULATION_METHOD_LABEL,
  type Forecast,
  type ItemScope,
} from './forecast';
import type { PaceInput } from './input';
import { pointedBelow, pointedInput } from './points';
import type { ForecastTeams } from './teamPace';
import { leftOutText, type PaceUnits } from './teamUnit';

export interface ForecastBase {
  model: MapModel;
  profile: Profile;
  links: Links;
  asOf: string;
  calendar: TeamCalendar | null;
  byId: Map<number, WorkItem>;
  forecastTeams?: ForecastTeams;
  team?: string;
  units?: PaceUnits;
}

function cardTypes(base: Pick<ForecastBase, 'model' | 'profile' | 'byId'>): Set<string> {
  const usePoints = base.profile.fields.points !== null;
  const level = (usePoints ? pointedBelow(base.profile, base.model, base.byId.values()) : null) ?? base.model.cardLevel;
  return new Set(base.profile.levels[level]?.types ?? []);
}

// Cards are single estimates, not plans, so only ancestors with card-level descendants can be forecast.
export function isForecastable(
  item: WorkItem,
  base: Pick<ForecastBase, 'model' | 'profile' | 'byId'>,
  kids: ReadonlyMap<number, WorkItem[]>,
): boolean {
  const types = cardTypes(base);
  if (types.size === 0 || types.has(item.item_type)) return false;
  return descendantsIn(item.id, kids).some((d) => types.has(d.item_type));
}

export function itemScope(item: WorkItem): ItemScope {
  return {
    id: item.id,
    label: `${item.item_type} #${item.id} ${item.title}`,
    state: item.state,
    category: item.state_category,
  };
}

export function forecastInput(base: ForecastBase): PaceInput {
  const { model, profile, links, asOf, calendar, forecastTeams, team, units, byId } = base;
  const cards: PaceInput = {
    model,
    profile,
    links,
    asOf,
    calendar,
    sprint: Math.max(0, currentIndex(model.columns, asOf)),
    usePoints: profile.fields.points !== null,
    visible: () => true,
    teams: forecastTeams,
    team,
    units,
  };
  return pointedInput(cards, byId.values());
}

export function forecastHint(d: Forecast): { text: string; title: string } {
  const { leftOut } = d;
  const done = d.notes.some((n) => n.includes(' is already '));
  const more = !done && leftOut > 0 && forecastNow(d).left > 0 ? ` ${leftOutText(leftOut)}` : '';
  const title = forecastSentence(d) + more;
  if (done || (forecastNow(d).left <= 0 && d.leftOut === 0)) return { text: 'done', title };
  if (!d.sim) return { text: 'no forecast', title };
  const name = d.sim.done50 === null ? '' : forecastStepName(d, d.sim.done50);
  return {
    text: name ? `≈ ${name} (50%, ${SIMULATION_METHOD_LABEL})` : `≈ beyond 100 sprints (${SIMULATION_METHOD_LABEL})`,
    title,
  };
}
