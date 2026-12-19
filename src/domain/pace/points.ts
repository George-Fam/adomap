/**
 * Which level carries the story points, for the pace charts that count them (burndown, cumulative
 * flow, velocity, forecast): they count the Sprint view's card level, so with Cards on a level whose
 * items have no points they would show zeros. No DOM.
 */
import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { visibleLevels, type MapModel } from '../mapModel';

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
