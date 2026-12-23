// Keep in sync with rebuild() in src/views/workspace/index.ts.
import type { WorkItem } from '../../src/api/generated/WorkItem';
import { snapshotSprints } from '../../src/domain/due';
import { anyItem, openItemLinks, splitItems, type ItemLinks } from '../../src/domain/linkItems';
import { buildMap, type MapColumn, type MapModel, type MapOptions } from '../../src/domain/mapModel';
import { paceUnits, type PaceUnits } from '../../src/domain/pace/teamUnit';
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
import { listedBy } from '../../src/domain/teams';
import { levelUnits } from '../../src/views/rollup/model';
import type { SnapshotDoc } from './cli';

export interface Context {
  doc: SnapshotDoc;
  model: MapModel;
  byId: Map<number, WorkItem>;
  linkItems: Map<number, WorkItem>;
  links: Links;
  openItemLinks: ItemLinks;
  waits: Map<number, Wait[]>;
  rows: CardRow[];
  cardIds: Set<number>;
  ready: Set<number>;
  isOwn: (item: WorkItem) => boolean;
  sprints: ReadonlyMap<string, MapColumn>;
  kids: Map<number, WorkItem[]>;
  asOf: string;
  units: PaceUnits;
  levelUnits: PaceUnits;
}

export function buildContext(doc: SnapshotDoc, options: MapOptions = {}): Context {
  const { snapshot, profile } = doc;
  const model = buildMap(snapshot, profile, options);
  const { counted, linkItems } = splitItems(snapshot.items, profile);
  const byId = new Map(counted.map((it) => [it.id, it]));
  const l = links(model);
  const rows = cardRows(model);
  const cards = rows.map((r) => r.item);
  const asOf = asOfDate(counted, doc.fetched_at);
  const isOwn = listedBy(snapshot, (doc.project?.team ?? '').trim() === '');
  const units = paceUnits({ ...snapshot, items: counted.filter(isOwn) }, profile, asOf, doc.project.team_units);
  return {
    doc: { ...doc, snapshot: { ...snapshot, items: counted } },
    model,
    byId,
    linkItems,
    links: l,
    openItemLinks: openItemLinks(snapshot.dependencies, { byId, linkItems }),
    waits: waitsOn(model),
    rows,
    cardIds: new Set(cards.map((c) => c.id)),
    ready: new Set(cards.filter((c) => isReady(c.id, l)).map((c) => c.id)),
    isOwn,
    sprints: snapshotSprints(model.columns, snapshot),
    kids: childrenIndex(counted),
    asOf,
    units,
    levelUnits: levelUnits(units, profile, model, byId.values()),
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
  const it = anyItem(ctx, id);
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
  let cur = anyItem(ctx, id);
  while (cur && !seen.has(cur.id)) {
    if (ctx.cardIds.has(cur.id)) return cur.id;
    seen.add(cur.id);
    cur = cur.parent === null ? undefined : anyItem(ctx, cur.parent);
  }
  return null;
}

// Parent links may contain cycles; stop if an id repeats.
export function lineage(ctx: Context, id: number): WorkItem[] {
  const out: WorkItem[] = [];
  const seen = new Set<number>([id]);
  let parent = anyItem(ctx, id)?.parent ?? null;
  while (parent !== null && !seen.has(parent)) {
    const it = anyItem(ctx, parent);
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
