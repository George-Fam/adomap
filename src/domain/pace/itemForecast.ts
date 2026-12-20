/**
 * What the app needs around `forecastItem` to forecast one work item from outside the Sprint view
 * (the detail panel, the Rollup): which items can be forecast, the input, and the one-line hint.
 */
import type { Profile } from '../../api/generated/Profile';
import type { TeamCalendar } from '../../api/generated/TeamCalendar';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { MapModel } from '../mapModel';
import { currentIndex } from '../sprints';
import { descendantsIn, type Links } from '../workspace';
import { forecastNow, forecastSentence, type Forecast, type ItemScope } from './forecast';
import type { PaceInput } from './input';

/** The workspace's context, the part the forecast reads. */
export interface ForecastBase {
  model: MapModel;
  profile: Profile;
  links: Links;
  asOf: string;
  calendar: TeamCalendar | null;
}

/** The types of the card level: the items whose story points the forecast counts. */
function cardTypes(base: Pick<ForecastBase, 'model' | 'profile'>): Set<string> {
  return new Set(base.profile.levels[base.model.cardLevel]?.types ?? []);
}

/**
 * Whether `item` can be forecast: it is not itself a card (a card is one estimate, not a plan) and
 * has card-level descendants. `kids` is the children index of the items.
 */
export function isForecastable(
  item: WorkItem,
  base: Pick<ForecastBase, 'model' | 'profile'>,
  kids: ReadonlyMap<number, WorkItem[]>,
): boolean {
  const types = cardTypes(base);
  if (types.size === 0 || types.has(item.item_type)) return false;
  return descendantsIn(item.id, kids).some((d) => types.has(d.item_type));
}

/** The item as the forecast names it: `Epic #48 Self-service onboarding`. */
export function itemScope(item: WorkItem): ItemScope {
  return {
    id: item.id,
    label: `${item.item_type} #${item.id} ${item.title}`,
    state: item.state,
    category: item.state_category,
  };
}

/** The pace input of an item forecast: the current sprint, every card (no Sprint view filters). */
export function forecastInput(base: ForecastBase): PaceInput {
  const { model, profile, links, asOf, calendar } = base;
  return {
    model,
    profile,
    links,
    asOf,
    calendar,
    sprint: Math.max(0, currentIndex(model.columns, asOf)),
    usePoints: profile.fields.points !== null,
    visible: () => true,
  };
}

/** The Rollup's compact answer for an item: `≈ Sprint 14 (50%)`, with the full sentence as its title. */
export function forecastHint(d: Forecast): { text: string; title: string } {
  const title = forecastSentence(d);
  if (d.notes.some((n) => n.includes(' is already ')) || forecastNow(d).left <= 0) return { text: 'done', title };
  if (!d.sim) return { text: 'no forecast', title };
  const sprint = d.sim.done50 === null ? undefined : d.future[d.sim.done50 - 1];
  return { text: sprint ? `≈ ${sprint.name} (50%)` : '≈ beyond 100 sprints', title };
}
