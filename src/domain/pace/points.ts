import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { ancestorOfType, columnIndex, isShownCard, type MapGroup, type MapModel } from '../mapModel';
import { tally } from '../workspace';
import type { PaceInput } from './input';
import type { PaceUnits } from './teamUnit';

interface Shown {
  units?: PaceUnits;
  model: Pick<MapModel, 'cardLevel'>;
  profile: Profile;
}

// The one level whose items count, whatever Cards shows; without points anywhere, the cards themselves.
export const countedLevel = ({ units, model }: Omit<Shown, 'profile'>): number => units?.level ?? model.cardLevel;

export const levelName = (profile: Profile, level: number): string =>
  profile.levels[level]?.name ?? `Level ${level + 1}`;

export const countedLevelText = (profile: Profile, level: number): string =>
  `Counted level: ${levelName(profile, level)}`;

// Null when the cards themselves are counted, so there is nothing to explain.
export function otherLevel(shown: Shown): string | null {
  const level = countedLevel(shown);
  return level === shown.model.cardLevel ? null : levelName(shown.profile, level);
}

export function otherLevelText(shown: Shown): string | null {
  return otherLevel(shown) && countedLevelText(shown.profile, countedLevel(shown));
}

export function levelItems(profile: Profile, items: Iterable<WorkItem>, level: number): WorkItem[] {
  const types = new Set(profile.levels[level]?.types ?? []);
  const shown = isShownCard(profile);
  return [...items].filter((it) => types.has(it.item_type) && shown(it));
}

export interface PointTotals {
  points: number;
  donePoints: number;
  // Null when the points are those of the cards.
  level: string | null;
}

export function pointTotals(shown: Shown, items: Iterable<WorkItem>): PointTotals {
  const { points, donePoints } = tally(levelItems(shown.profile, items, countedLevel(shown)));
  return { points, donePoints, level: otherLevel(shown) };
}

type Countable = Pick<PaceInput, 'model' | 'profile' | 'visible' | 'units'>;

type Visible = PaceInput['visible'];

// The items of the counted level in their groups, once for any filter. A filter goes by the cards shown: an item stays
// when the card above it does, or one of the cards below it. Null when the cards themselves are counted.
export function countedPlaces(
  input: Omit<Countable, 'visible'>,
  items: Iterable<WorkItem>,
): { model: MapModel; visibleBy: (visible: Visible) => Visible } | null {
  const level = countedLevel(input);
  const { profile, model } = input;
  if (level === model.cardLevel) return null;
  const all = [...items];
  const byId = new Map(all.map((it) => [it.id, it]));
  const typesOf = (i: number): Set<string> => new Set(profile.levels[i]?.types ?? []);
  const cardsOf = new Map<number, number[]>();
  const link = (id: number, card: number): void => void cardsOf.set(id, [...(cardsOf.get(id) ?? []), card]);
  const at = levelInput(input, all, level);
  if (level > model.cardLevel) {
    const cards = typesOf(model.cardLevel);
    for (const it of at.model.groups.flatMap((g) => g.cells.flat()))
      link(it.id, ancestorOfType(it, byId, cards)?.id ?? it.id);
  } else {
    const counted = typesOf(level);
    for (const card of model.groups.flatMap((g) => g.cells.flat())) {
      const above = ancestorOfType(card, byId, counted);
      if (above) link(above.id, card.id);
    }
  }
  return { model: at.model, visibleBy: (visible) => (id) => cardsOf.get(id)?.some(visible) ?? visible(id) };
}

// The same input with the items of the counted level as its cards.
export function countedInput<T extends Countable>(input: T, items: Iterable<WorkItem>): T {
  const places = countedPlaces(input, items);
  return places ? { ...input, model: places.model, visible: places.visibleBy(input.visible) } : input;
}

// The same input with the items of one level as its cards, whatever level is shown. The groups keep their places;
// items above or outside all of them come last, under no group.
export function levelInput<T extends Omit<Countable, 'visible'>>(
  input: T,
  items: Iterable<WorkItem>,
  level: number,
): T {
  const { profile, model } = input;
  const all = [...items];
  const byId = new Map(all.map((it) => [it.id, it]));
  const { columns } = model;
  const at = columnIndex(columns);
  const unplanned = columns.length - 1;
  const groups = model.groups.map((g): MapGroup => ({ item: g.item, cells: columns.map(() => []) }));
  const byGroup = new Map(groups.map((g) => [g.item?.id ?? null, g]));
  const groupTypes = new Set(profile.levels[model.groupLevel]?.types ?? []);
  for (const it of levelItems(profile, all, level)) {
    const above = byGroup.has(it.id) ? it : ancestorOfType(it, byId, groupTypes);
    let group = (above && byGroup.get(above.id)) ?? byGroup.get(null);
    if (!group) {
      group = { item: null, cells: columns.map(() => []) };
      groups.push(group);
      byGroup.set(null, group);
    }
    group.cells[at.get(it.iteration) ?? unplanned]?.push(it);
  }
  return {
    ...input,
    model: { ...model, cardLevel: level, groups, waves: null, cycles: [], edges: [], openLinks: [] },
  };
}
