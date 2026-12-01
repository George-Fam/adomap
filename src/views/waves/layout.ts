import type { WorkItem } from '../../api/generated/WorkItem';

/**
 * Sizes in stage pixels (scale 1). Cards have a fixed size (room for a 3-line title) so the
 * layout needs no DOM measuring.
 */
export const CARD_W = 260;
export const CARD_H = 84;
/** Gap between two wave columns: arrows only show for a chain by default, so it stays narrow. */
const COL_GAP = 28;
/** Gap between two sub-columns inside one wave column. */
const SUB_GAP = 10;
const ROW_GAP = 6;
/** Padding around the cards of a lane, and left of the first column. */
export const PAD = 8;
/** A lane cell taller than this many cards is split into sub-columns. */
const STACK_LIMIT = 8;
const MAX_SUBS = 3;

export type Edge = readonly [number, number];

export interface WaveLane {
  /** Group item id, null for "Ungrouped". */
  key: number | null;
  cards: readonly WorkItem[];
}

export interface WaveInput {
  lanes: readonly WaveLane[];
  /** Card id -> wave (0-based); cards on or behind a cycle have none. */
  waves: ReadonlyMap<number, number>;
  edges: readonly Edge[];
  /** Cards to show (workspace filters, done toggle). */
  visible: (id: number) => boolean;
  /** Put cards with no dependency link at all in wave 1 (else leave them out). */
  showUnlinked: boolean;
}

export interface WaveColumn {
  /** Wave index (0-based), or null for the trailing "cycle / after cycle" column. */
  wave: number | null;
  x: number;
  width: number;
  subs: number;
  /** Cards shown in the column. */
  count: number;
}

export interface LaneBox {
  /** Index into `WaveInput.lanes`. */
  lane: number;
  top: number;
  height: number;
  /** Cards shown in the lane. */
  count: number;
}

export interface WaveLayout {
  /** Columns with at least one shown card, left to right. Wave numbers keep their gaps. */
  columns: WaveColumn[];
  /** Lanes with at least one shown card, top to bottom. */
  lanes: LaneBox[];
  /** Top-left corner of each shown card, in stage space (origin: first column, first lane). */
  cards: Map<number, { x: number; y: number }>;
  width: number;
  height: number;
  /** Cards with no dependency link (shown or not). */
  unlinked: number;
}

/** Cards that appear in at least one edge. */
export function linkedIds(edges: readonly Edge[]): Set<number> {
  const s = new Set<number>();
  for (const [a, b] of edges) {
    s.add(a);
    s.add(b);
  }
  return s;
}

/**
 * Places the shown cards into lanes (rows) and wave columns. Lanes and columns without a shown
 * card are left out; a lane is exactly as tall as its tallest cell. Inside a cell, cards follow
 * the mean height of their predecessors (fewer crossings), then rank, then id.
 */
export function layoutWaves(input: WaveInput): WaveLayout {
  const linked = linkedIds(input.edges);
  const all = input.lanes.flatMap((l) => l.cards);
  const unlinked = all.filter((c) => !linked.has(c.id)).length;
  const shown = (c: WorkItem): boolean => (input.showUnlinked || linked.has(c.id)) && input.visible(c.id);

  // Column of a card: its wave, or the trailing column when it has none.
  let nWaves = 0;
  for (const w of input.waves.values()) nWaves = Math.max(nWaves, w + 1);
  const colOf = (id: number): number => input.waves.get(id) ?? nWaves;
  const nCols = nWaves + 1;

  // cells[lane][col]
  const cells: WorkItem[][][] = input.lanes.map((l) => {
    const row: WorkItem[][] = Array.from({ length: nCols }, () => []);
    for (const c of l.cards) if (shown(c)) row[colOf(c.id)]?.push(c);
    return row;
  });

  const columns: WaveColumn[] = [];
  const colIndex = new Map<number, WaveColumn>();
  let x = PAD;
  for (let k = 0; k < nCols; k += 1) {
    const sizes = cells.map((row) => row[k]?.length ?? 0);
    const count = sizes.reduce((a, b) => a + b, 0);
    if (count === 0) continue;
    const subs = Math.min(MAX_SUBS, Math.max(1, Math.ceil(Math.max(...sizes) / STACK_LIMIT)));
    const width = subs * CARD_W + (subs - 1) * SUB_GAP;
    const col: WaveColumn = { wave: k < nWaves ? k : null, x, width, subs, count };
    columns.push(col);
    colIndex.set(k, col);
    x += width + COL_GAP;
  }
  const width = columns.length > 0 ? x - COL_GAP + PAD : 0;

  // Lane heights: the tallest cell, plus padding.
  const lanes: LaneBox[] = [];
  let top = 0;
  cells.forEach((row, lane) => {
    const count = row.reduce((n, c) => n + c.length, 0);
    if (count === 0) return;
    const rows = Math.max(...row.map((c, k) => Math.ceil(c.length / (colIndex.get(k)?.subs ?? 1))));
    const height = rows * (CARD_H + ROW_GAP) - ROW_GAP + 2 * PAD;
    lanes.push({ lane, top, height, count });
    top += height;
  });

  // Ordering and placement, column by column so predecessors are already placed.
  const before = new Map<number, number[]>();
  for (const [p, s] of input.edges) before.set(s, [...(before.get(s) ?? []), p]);
  const cards = new Map<number, { x: number; y: number }>();
  const laneTop = new Map(lanes.map((l) => [l.lane, l.top]));
  for (let k = 0; k < nCols; k += 1) {
    const col = colIndex.get(k);
    if (!col) continue;
    cells.forEach((row, lane) => {
      const cell = row[k] ?? [];
      const t = laneTop.get(lane);
      if (cell.length === 0 || t === undefined) return;
      const key = (c: WorkItem): number => {
        const ys = (before.get(c.id) ?? []).flatMap((p) => {
          const pos = cards.get(p);
          return pos ? [pos.y] : [];
        });
        return ys.length > 0 ? ys.reduce((a, b) => a + b, 0) / ys.length : Infinity;
      };
      const keyed = cell.map((c) => ({ c, k: key(c) }));
      // Infinity - Infinity is NaN, which is falsy: ties fall through to the next key.
      keyed.sort((a, b) => a.k - b.k || (a.c.rank ?? Infinity) - (b.c.rank ?? Infinity) || a.c.id - b.c.id);
      const rowsHere = Math.ceil(cell.length / col.subs);
      keyed.forEach(({ c }, i) => {
        const sub = Math.floor(i / rowsHere);
        const r = i % rowsHere;
        cards.set(c.id, {
          x: col.x + sub * (CARD_W + SUB_GAP),
          y: t + PAD + r * (CARD_H + ROW_GAP),
        });
      });
    });
  }

  return { columns, lanes, cards, width, height: top, unlinked };
}
