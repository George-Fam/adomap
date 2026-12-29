import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { MapModel } from '../mapModel';
import { byBacklog, childrenIndex, descendantsIn, tally } from '../workspace';
import { countedInput, countedPlaces, levelItems } from './points';
import type { PaceUnits } from './teamUnit';
import type { BurndownUnit } from './unit';

export interface Share {
  unit: BurndownUnit;
  total: number;
  done: number;
  inProgress: number;
  blocked: number;
}

export type IsHeld = (it: WorkItem) => boolean;

export interface ShareScope {
  profile: Profile;
  units?: PaceUnits;
  isOwn: (it: WorkItem) => boolean;
  // Without it no open item counts as blocked.
  isHeld?: IsHeld;
}

export const sharePart = (s: Share): number => (s.total > 0 ? s.done / s.total : 0);

// The one measure of progress: the points of the counted items, and all items of `work` only without such points.
export function shareOf(work: readonly WorkItem[], counted: readonly WorkItem[], isHeld?: IsHeld): Share {
  const p = tally(counted, isHeld);
  if (p.points > 0) {
    const { points, donePoints, inProgressPoints, blockedPoints } = p;
    return { unit: 'points', total: points, done: donePoints, inProgress: inProgressPoints, blocked: blockedPoints };
  }
  const { count, done, inProgress, blocked } = tally(work, isHeld);
  return { unit: 'count', total: count, done, inProgress, blocked };
}

// An item's own points say nothing about how far the work below it is, so only the points below count. Without live
// work of its own team below, the item itself is the work.
export function itemShare(
  item: WorkItem,
  below: readonly WorkItem[],
  { profile, units, isOwn, isHeld }: ShareScope,
): Share {
  const work = below.filter((it) => isOwn(it) && it.state_category !== 'removed');
  return work.length > 0
    ? shareOf(work, countedOf(profile, units, work), isHeld)
    : shareOf([item].filter(isOwn), [], isHeld);
}

export interface CardWork {
  work: WorkItem[];
  subtree: WorkItem[];
}

// Stop at nested cards so each card owns its work and group totals count no item twice.
export function cardWorkFinder(
  model: Pick<MapModel, 'groups'>,
  items: Iterable<WorkItem>,
): (card: WorkItem) => CardWork {
  const cards = new Set(model.groups.flatMap((g) => g.cells.flat().map((c) => c.id)));
  const kids = childrenIndex([...items].filter((it) => !cards.has(it.id)));
  const known = new Map<number, CardWork>();
  return (card) => {
    let own = known.get(card.id);
    if (!own) {
      const below = descendantsIn(card.id, kids).sort(byBacklog);
      own = { work: below.length > 0 ? below : [card], subtree: [card, ...below] };
      known.set(card.id, own);
    }
    return own;
  };
}

// The items of the counted level for each group, in the order of the groups, as the Sprint view and the forecast count
// them; items under no group come last. Null without points anywhere: then all work below a card counts.
export function countedGroupsFinder(
  input: Omit<Parameters<typeof countedInput>[0], 'visible'>,
  items: Iterable<WorkItem>,
): (visible: (id: number) => boolean) => WorkItem[][] | null {
  if (!input.units || input.units.level === null) return () => null;
  const places = countedPlaces(input, items);
  const groups = (places?.model ?? input.model).groups.map((g) => g.cells.flat());
  return (visible) => {
    const shown = places?.visibleBy(visible) ?? visible;
    return groups.map((g) => g.filter((it) => shown(it.id)));
  };
}

export const countedGroups = (input: Parameters<typeof countedInput>[0], items: Iterable<WorkItem>) =>
  countedGroupsFinder(input, items)(input.visible);

// The counted items of one item: itself or those below it.
export function countedOf(profile: Profile, units: PaceUnits | undefined, subtree: readonly WorkItem[]): WorkItem[] {
  return units && units.level !== null ? levelItems(profile, subtree, units.level) : [];
}

export const notItself = (self: WorkItem | null, counted: readonly WorkItem[]): WorkItem[] =>
  counted.filter((it) => it.id !== self?.id);

export interface GroupWork {
  work: WorkItem[];
  counted: WorkItem[];
}

export type GroupWorkOf = (visible: (id: number) => boolean) => GroupWork[];

export const groupShare = (g: GroupWork | undefined): Share => shareOf(g?.work ?? [], g?.counted ?? []);

// What `shareOf` needs for each group of the map, in the order of the groups, from its visible cards. A removed card is
// neither work nor progress, so live items beneath it do not count either.
export function groupWorkFinder(
  { model, profile, units, isOwn }: ShareScope & { model: MapModel },
  items: Iterable<WorkItem>,
): GroupWorkOf {
  const all = [...items];
  const cardWork = cardWorkFinder(model, all);
  const countedBy = countedGroupsFinder({ model, profile, units }, all);
  const removed = new Set(all.filter((it) => it.state_category === 'removed').map((it) => it.id));
  return (shown) => {
    const visible = (id: number): boolean => shown(id) && !removed.has(id);
    const counted = countedBy(visible);
    return model.groups.map((g, i) => {
      const cards = g.cells.flat().filter((c) => visible(c.id));
      return {
        work: cards.flatMap((c) => cardWork(c).work).filter(isOwn),
        counted: notItself(g.item, counted?.[i] ?? []).filter(isOwn),
      };
    });
  };
}
