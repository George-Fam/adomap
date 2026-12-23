import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { ancestorOfType, columnIndex, visibleLevels, type MapModel } from '../mapModel';
import type { PaceInput } from './input';

export type PointsLevel = { kind: 'here' } | { kind: 'elsewhere'; level: number; note: string; action: string };

export function pointsLevel(
  profile: Profile,
  model: Pick<MapModel, 'groupLevel' | 'cardLevel'>,
  items: Iterable<WorkItem>,
): PointsLevel {
  if (!profile.fields.points) return { kind: 'here' };
  const hidden = new Set(profile.hidden_types);
  const pointed = new Set<string>();
  for (const it of items) if (it.points !== null && !hidden.has(it.item_type)) pointed.add(it.item_type);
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
  const types = new Set(profile.levels[level]?.types ?? []);
  const cardTypes = new Set(profile.levels[model.cardLevel]?.types ?? []);
  const hiddenTypes = new Set(profile.hidden_types);
  const hiddenStates = new Set(profile.hidden_states);
  const byId = new Map(all.map((it) => [it.id, it]));
  const columns = model.columns;
  const at = columnIndex(columns);
  const unplanned = columns.length - 1;
  const cells: WorkItem[][] = columns.map(() => []);
  const shownBy = new Map<number, number>();
  for (const it of all) {
    if (!types.has(it.item_type) || hiddenTypes.has(it.item_type) || hiddenStates.has(it.state)) continue;
    cells[at.get(it.iteration) ?? unplanned]?.push(it);
    shownBy.set(it.id, ancestorOfType(it, byId, cardTypes)?.id ?? it.id);
  }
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
    visible: (id) => input.visible(shownBy.get(id) ?? id),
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

export function levelNoun(profile: Profile, level: number, n: number): string {
  const l = profile.levels[level];
  if (!l) return n === 1 ? 'item' : 'items';
  const only = l.types.length === 1 ? l.types[0] : undefined;
  return n === 1 && only !== undefined ? only : l.name;
}
