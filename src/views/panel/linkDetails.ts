import type { ConflictKind } from '../../domain/roadmapConflicts';
import { isDone } from '../../domain/workspace';
import type { ViewContext } from '../contract';
import { conflictFinder } from '../roadmap/conflictFinder';

const MAX_THROUGH = 3;

export interface Through {
  there: number | null;
  here: number | null;
}

export interface LinkDetail {
  through: Through[];
  more: number;
  conflict: ConflictKind | null;
}

export interface LinkDetails {
  before: ReadonlyMap<number, LinkDetail>;
  after: ReadonlyMap<number, LinkDetail>;
}

export function linkDetails(
  ctx: Pick<ViewContext, 'model' | 'byId' | 'linkItems' | 'forecastTeams' | 'lanes'>,
  id: number,
): LinkDetails {
  const before = new Map<number, LinkDetail>();
  const after = new Map<number, LinkDetail>();
  const mine = ctx.linkItems.has(id) ? [] : ctx.model.openLinks.filter((l) => l.edge.includes(id));
  if (mine.length === 0) return { before, after };
  const conflictOf = conflictFinder(ctx);
  for (const { edge, items } of mine) {
    const [pred, succ] = edge;
    const waits = succ === id;
    const other = waits ? pred : succ;
    const card = ctx.byId.get(other);
    // A finished card on the waiting side already has its own panel line, so naming it again
    // would show it twice. The Blocks list has no such line.
    const named = waits && card !== undefined && isDone(card);
    const through = new Map<string, Through>();
    for (const [a, b] of items) {
      const [far, near] = waits ? [a, b] : [b, a];
      const there = named || far === other ? null : far;
      const here = near === id ? null : near;
      if (there !== null || here !== null) through.set(`${there}>${here}`, { there, here });
    }
    (waits ? before : after).set(other, {
      through: [...through.values()].slice(0, MAX_THROUGH),
      more: Math.max(0, through.size - MAX_THROUGH),
      conflict: conflictOf(pred, succ),
    });
  }
  return { before, after };
}
