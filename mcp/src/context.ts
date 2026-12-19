// The page's models, built the way the workspace builds them (src/views/workspace/index.ts,
// `rebuild`). Levels: as asked, else the page's default, the first two visible levels of the profile.
import type { WorkItem } from '../../src/api/generated/WorkItem';
import { buildMap, type MapColumn, type MapModel, type MapOptions } from '../../src/domain/mapModel';
import {
  asOfDate,
  cardRows,
  childrenIndex,
  isReady,
  links,
  type CardRow,
  type Links,
} from '../../src/domain/workspace';
import type { SnapshotDoc } from './cli';

export interface Context {
  doc: SnapshotDoc;
  model: MapModel;
  byId: Map<number, WorkItem>;
  links: Links;
  rows: CardRow[];
  cardIds: Set<number>;
  /** Cards with no open direct predecessor. */
  ready: Set<number>;
  kids: Map<number, WorkItem[]>;
  /** The fetch time (not before the newest change): the page's reference time. */
  asOf: string;
}

export function buildContext(doc: SnapshotDoc, options: MapOptions = {}): Context {
  const { snapshot, profile } = doc;
  const model = buildMap(snapshot, profile, options);
  const byId = new Map(snapshot.items.map((it) => [it.id, it]));
  const l = links(model);
  const rows = cardRows(model);
  const cards = rows.map((r) => r.item);
  return {
    doc,
    model,
    byId,
    links: l,
    rows,
    cardIds: new Set(cards.map((c) => c.id)),
    ready: new Set(cards.filter((c) => isReady(c.id, l, byId)).map((c) => c.id)),
    kids: childrenIndex(snapshot.items),
    asOf: asOfDate(snapshot.items, doc.fetched_at),
  };
}

/** Id, title, type and state: how every tool names an item. */
export interface Brief {
  id: number;
  title: string;
  type: string;
  state: string;
}

export function brief(it: WorkItem): Brief {
  return { id: it.id, title: it.title, type: it.item_type, state: it.state };
}

/** The item as a Brief, or the bare id when it is not in the data (hidden or not fetched). */
export function ref(ctx: Context, id: number): Brief | { id: number } {
  const it = ctx.byId.get(id);
  return it ? brief(it) : { id };
}

/** Sprint name of a column index, or null. */
export function columnName(columns: readonly MapColumn[], i: number | null): string | null {
  return i === null ? null : (columns[i]?.name ?? null);
}

/** The card an item rolls up to: itself, or its nearest card ancestor. Null above the card level. */
export function cardOf(ctx: Context, id: number): number | null {
  const seen = new Set<number>();
  let cur = ctx.byId.get(id);
  while (cur && !seen.has(cur.id)) {
    if (ctx.cardIds.has(cur.id)) return cur.id;
    seen.add(cur.id);
    cur = cur.parent === null ? undefined : ctx.byId.get(cur.parent);
  }
  return null;
}

/** Parent, grandparent... up to the top. Tolerant of loops. */
export function lineage(ctx: Context, id: number): WorkItem[] {
  const out: WorkItem[] = [];
  const seen = new Set<number>([id]);
  let parent = ctx.byId.get(id)?.parent ?? null;
  while (parent !== null && !seen.has(parent)) {
    const it = ctx.byId.get(parent);
    if (!it) break;
    out.push(it);
    seen.add(it.id);
    parent = it.parent;
  }
  return out;
}

/** The first `limit` entries, and how many were left out. */
export function capped<T>(list: readonly T[], limit: number): { items: T[]; more: number } {
  return { items: list.slice(0, limit), more: Math.max(0, list.length - limit) };
}
