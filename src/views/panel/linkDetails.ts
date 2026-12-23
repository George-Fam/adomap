import { isRisk, linkJudge, type LinkDates, type LinkJudge } from '../../domain/due';
import type { ConflictKind } from '../../domain/roadmapConflicts';
import { isDone, linksOf, type Links } from '../../domain/workspace';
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
  // Dependency risks, longest first; without any, one link whose dates cannot be compared.
  dates: LinkDates[];
  moreRisks: number;
}

export interface LinkDetails {
  before: ReadonlyMap<number, LinkDetail>;
  after: ReadonlyMap<number, LinkDetail>;
}

type Context = Pick<
  ViewContext,
  'model' | 'byId' | 'linkItems' | 'openItemLinks' | 'sprints' | 'forecastTeams' | 'lanes'
>;

function datesOf(
  judge: LinkJudge,
  items: ReadonlyArray<readonly [number, number]>,
): Pick<LinkDetail, 'dates' | 'moreRisks'> {
  // Two items can be linked twice, by different link types: that is still one risk.
  const once = new Map(items.map((pair) => [pair.join('>'), pair]));
  const all = [...once.values()].flatMap(([p, s]) => judge(p, s) ?? []);
  const risks = all.filter(isRisk).sort((a, b) => b.days - a.days);
  if (risks.length === 0) return { dates: all.filter((d) => d.days === null).slice(0, 1), moreRisks: 0 };
  return { dates: risks.slice(0, MAX_THROUGH), moreRisks: Math.max(0, risks.length - MAX_THROUGH) };
}

export function isCardOf(ctx: Pick<ViewContext, 'model'>, id: number): boolean {
  return ctx.model.groups.some((g) => g.cells.some((c) => c.some((w) => w.id === id)));
}

// An item that is no card at the chosen level: its own open links, the ones Attention judges.
export function ownLinks(ctx: Pick<ViewContext, 'openItemLinks'>): Links {
  const open = linksOf(ctx.openItemLinks.exact.map(({ pred, succ }) => [pred, succ] as const));
  return { ...open, open };
}

export function linkDetails(ctx: Context, id: number): LinkDetails {
  const before = new Map<number, LinkDetail>();
  const after = new Map<number, LinkDetail>();
  const judge = linkJudge(ctx);
  // Planning conflicts exist between cards only, so these links have none.
  if (!isCardOf(ctx, id)) {
    for (const { pred, succ } of ctx.openItemLinks.exact) {
      if (pred !== id && succ !== id) continue;
      const detail = { through: [], more: 0, conflict: null, ...datesOf(judge, [[pred, succ]]) };
      if (succ === id) before.set(pred, detail);
      else after.set(succ, detail);
    }
    return { before, after };
  }
  const mine = ctx.model.openLinks.filter((l) => l.edge.includes(id));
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
      ...datesOf(judge, items),
    });
  }
  return { before, after };
}
