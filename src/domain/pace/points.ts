/**
 * Which level carries the story points, for the pace charts that count them (burndown, cumulative
 * flow, velocity, forecast): they count the Sprint view's card level, or the level below it that
 * carries the points (`pointedInput`). With Cards below a level whose items have the points, they
 * would show zeros. No DOM.
 */
import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { columnIndex, visibleLevels, type MapModel } from '../mapModel';
import type { PaceInput } from './input';

export type PointsLevel =
  /** The card level has points, or nothing does (no points field, no estimated item): the charts' own notes apply. */
  | { kind: 'here' }
  /** The card level has none, `level` (an index into the profile's levels) has some. */
  | { kind: 'elsewhere'; level: number; note: string; action: string };

/**
 * Whether the card level's items carry story points, and if not, the level to show instead: the
 * nearest level below it whose items have some, else the nearest above it (not above the row level,
 * which the Cards choice cannot pick). `items`: every fetched item.
 */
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
  const choices = visibleLevels(profile).filter((i) => i >= model.groupLevel && i !== card && has(i));
  const level = choices.find((i) => i > card) ?? choices.filter((i) => i < card).at(-1);
  if (level === undefined) return { kind: 'here' };
  const name = (i: number): string => profile.levels[i]?.name ?? `Level ${i + 1}`;
  return {
    kind: 'elsewhere',
    level,
    note: `${name(card)} have no story points; points are on ${name(level)}.`,
    action: `Show ${name(level)}`,
  };
}

/**
 * The level below the card level whose items carry the story points, when the card level's do not
 * (`pointsLevel` points below): the pace counts there. Null when the card level has points, when no
 * level below it has any, or without a points field.
 */
export function pointedBelow(
  profile: Profile,
  model: Pick<MapModel, 'groupLevel' | 'cardLevel'>,
  items: Iterable<WorkItem>,
): number | null {
  const at = pointsLevel(profile, model, items);
  return at.kind === 'elsewhere' && at.level > model.cardLevel ? at.level : null;
}

/**
 * `input` counting the items of the level below the cards that carries the story points
 * (`pointedBelow`), when the cards have none: a Feature's remaining work and the velocity are then
 * its Stories' points. The columns stay; those items fill them in one group, the profile's hidden
 * types and states left out. One counts when its nearest card ancestor is shown by the Sprint view's
 * filters (itself without one). `input` itself otherwise, and without points.
 */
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
  /** The nearest ancestor at the card level, or null (loops tolerated). */
  const cardOf = (it: WorkItem): WorkItem | null => {
    const seen = new Set([it.id]);
    for (let p = it.parent === null ? undefined : byId.get(it.parent); p && !seen.has(p.id);) {
      if (cardTypes.has(p.item_type)) return p;
      seen.add(p.id);
      p = p.parent === null ? undefined : byId.get(p.parent);
    }
    return null;
  };
  const columns = model.columns;
  const at = columnIndex(columns);
  const unplanned = columns.length - 1;
  const cells: WorkItem[][] = columns.map(() => []);
  const shownBy = new Map<number, number>();
  for (const it of all) {
    if (!types.has(it.item_type) || hiddenTypes.has(it.item_type) || hiddenStates.has(it.state)) continue;
    cells[at.get(it.iteration) ?? unplanned]?.push(it);
    shownBy.set(it.id, cardOf(it)?.id ?? it.id);
  }
  return {
    ...input,
    model: { ...model, cardLevel: level, groups: [{ item: null, cells }], waves: null, cycles: [], edges: [] },
    visible: (id) => input.visible(shownBy.get(id) ?? id),
  };
}

/**
 * The items of the level below the cards that carries the story points (`pointedBelow`) whose
 * nearest card ancestor is one of `cards`, the profile's hidden types and states left out: the
 * points the toolbar's totals count when the cards have none. Null when the cards carry the points
 * (or nothing does).
 */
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
    const seen = new Set([it.id]);
    for (let p = it.parent === null ? undefined : byId.get(it.parent); p && !seen.has(p.id);) {
      if (cardTypes.has(p.item_type)) return cards.has(p.id);
      seen.add(p.id);
      p = p.parent === null ? undefined : byId.get(p.parent);
    }
    return false;
  };
  const out = all.filter(
    (it) => types.has(it.item_type) && !hiddenTypes.has(it.item_type) && !hiddenStates.has(it.state) && under(it),
  );
  return { level, items: out };
}

/**
 * What `n` items of `level` are called: the level's name (the profile's, a plural such as
 * "Stories"), or its one type's name for a single item.
 */
export function levelNoun(profile: Profile, level: number, n: number): string {
  const l = profile.levels[level];
  if (!l) return n === 1 ? 'item' : 'items';
  const only = l.types.length === 1 ? l.types[0] : undefined;
  return n === 1 && only !== undefined ? only : l.name;
}
