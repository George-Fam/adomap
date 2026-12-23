import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { ancestorOfType, columnIndex, isShownCard, visibleLevels, type MapModel } from '../mapModel';
import type { PaceInput } from './input';

export type PointsLevel = { kind: 'here' } | { kind: 'elsewhere'; level: number; note: string; action: string };

export function pointsLevel(
  profile: Profile,
  model: Pick<MapModel, 'groupLevel' | 'cardLevel'>,
  items: Iterable<WorkItem>,
): PointsLevel {
  if (!profile.fields.points) return { kind: 'here' };
  const shown = isShownCard(profile);
  const pointed = new Set<string>();
  for (const it of items) if (it.points !== null && shown(it)) pointed.add(it.item_type);
  const has = (i: number): boolean => (profile.levels[i]?.types ?? []).some((t) => pointed.has(t));
  const card = model.cardLevel;
  if (has(card)) return { kind: 'here' };
  // Only suggest levels at or below groupLevel, since the Cards picker cannot select above rows.
  const choices = visibleLevels(profile).filter((i) => i >= model.groupLevel && i !== card && has(i));
  const level = choices.find((i) => i > card) ?? choices.filter((i) => i < card).at(-1);
  if (level === undefined) return { kind: 'here' };
  const name = (i: number): string => profile.levels[i]?.name ?? `Level ${i + 1}`;
  return {
    kind: 'elsewhere',
    level,
    note: `${name(card)} have no points; points are on ${name(level)}.`,
    action: `Show ${name(level)}`,
  };
}

export function pointedBelow(
  profile: Profile,
  model: Pick<MapModel, 'groupLevel' | 'cardLevel'>,
  items: Iterable<WorkItem>,
): number | null {
  const at = pointsLevel(profile, model, items);
  return at.kind === 'elsewhere' && at.level > model.cardLevel ? at.level : null;
}

export function pointedInput(input: PaceInput, items: Iterable<WorkItem>): PaceInput {
  if (!input.usePoints) return input;
  const all = [...items];
  const level = pointedBelow(input.profile, input.model, all);
  if (level === null) return input;
  const { profile, model } = input;
  const cardTypes = new Set(profile.levels[model.cardLevel]?.types ?? []);
  const byId = new Map(all.map((it) => [it.id, it]));
  const at = levelInput(input, all, level);
  const shownBy = new Map<number, number>();
  for (const it of at.model.groups.flatMap((g) => g.cells.flat()))
    shownBy.set(it.id, ancestorOfType(it, byId, cardTypes)?.id ?? it.id);
  return { ...at, visible: (id) => input.visible(shownBy.get(id) ?? id) };
}

// The same input with the items of one level as its cards, whatever level is shown.
export function levelInput(input: PaceInput, items: Iterable<WorkItem>, level: number): PaceInput {
  const { profile, model } = input;
  const types = new Set(profile.levels[level]?.types ?? []);
  const shown = isShownCard(profile);
  const { columns } = model;
  const at = columnIndex(columns);
  const unplanned = columns.length - 1;
  const cells: WorkItem[][] = columns.map(() => []);
  for (const it of items) if (types.has(it.item_type) && shown(it)) cells[at.get(it.iteration) ?? unplanned]?.push(it);
  return {
    ...input,
    model: {
      ...model,
      cardLevel: level,
      groups: [{ item: null, cells }],
      waves: null,
      cycles: [],
      edges: [],
      openLinks: [],
    },
  };
}

export function pointedWork(
  profile: Profile,
  model: Pick<MapModel, 'groupLevel' | 'cardLevel'>,
  items: Iterable<WorkItem>,
  cards: ReadonlySet<number>,
): { level: number; items: WorkItem[] } | null {
  const all = [...items];
  const level = pointedBelow(profile, model, all);
  if (level === null) return null;
  const types = new Set(profile.levels[level]?.types ?? []);
  const cardTypes = new Set(profile.levels[model.cardLevel]?.types ?? []);
  const hiddenTypes = new Set(profile.hidden_types);
  const hiddenStates = new Set(profile.hidden_states);
  const byId = new Map(all.map((it) => [it.id, it]));
  const under = (it: WorkItem): boolean => {
    const card = ancestorOfType(it, byId, cardTypes);
    return card !== null && cards.has(card.id);
  };
  const out = all.filter(
    (it) => types.has(it.item_type) && !hiddenTypes.has(it.item_type) && !hiddenStates.has(it.state) && under(it),
  );
  return { level, items: out };
}

export const countedLevelText = (profile: Profile, level: number): string =>
  `Counted level: ${profile.levels[level]?.name ?? ''}`;
