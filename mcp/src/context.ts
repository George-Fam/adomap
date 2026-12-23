// Keep in sync with rebuild() in src/views/workspace/index.ts.
import type { WorkItem } from '../../src/api/generated/WorkItem';
import { buildMap, type MapColumn, type MapModel, type MapOptions } from '../../src/domain/mapModel';
import {
  asOfDate,
  cardRows,
  childrenIndex,
  isReady,
  links,
  waitsOn,
  type CardRow,
  type Links,
  type Wait,
} from '../../src/domain/workspace';
import type { SnapshotDoc } from './cli';

export interface Context {
  doc: SnapshotDoc;
  model: MapModel;
  byId: Map<number, WorkItem>;
  links: Links;
  waits: Map<number, Wait[]>;
  rows: CardRow[];
  cardIds: Set<number>;
  ready: Set<number>;
  kids: Map<number, WorkItem[]>;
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
    waits: waitsOn(model),
    rows,
    cardIds: new Set(cards.map((c) => c.id)),
    ready: new Set(cards.filter((c) => isReady(c.id, l)).map((c) => c.id)),
    kids: childrenIndex(snapshot.items),
    asOf: asOfDate(snapshot.items, doc.fetched_at),
  };
}

export interface Brief {
  id: number;
  title: string;
  type: string;
  state: string;
}

export function brief(it: WorkItem): Brief {
  return { id: it.id, title: it.title, type: it.item_type, state: it.state };
}

export function ref(ctx: Context, id: number): Brief | { id: number } {
  const it = ctx.byId.get(id);
  return it ? brief(it) : { id };
}

export function waitingOn(ctx: Context, card: number): Array<Brief | { id: number; in_done_card?: object }> {
  return (ctx.waits.get(card) ?? []).map((w) => ({
    ...ref(ctx, w.id),
    ...(w.inDone === null ? {} : { in_done_card: ref(ctx, w.inDone) }),
  }));
}

export function columnName(columns: readonly MapColumn[], i: number | null): string | null {
  return i === null ? null : (columns[i]?.name ?? null);
}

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

// Parent links may contain cycles; stop if an id repeats.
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

export function capped<T>(list: readonly T[], limit: number): { items: T[]; more: number } {
  return { items: list.slice(0, limit), more: Math.max(0, list.length - limit) };
}
