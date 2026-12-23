import { byBacklog } from '../../domain/workspace';
import type { WorkItem } from '../../api/generated/WorkItem';

// Fixed stage-pixel card size (scale 1) so layout needs no DOM measurement.
export const CARD_W = 260;
export const CARD_H = 84;
// Narrow gap because arrows only show for one chain by default.
export const COL_GAP = 28;
export const SUB_GAP = 24;
export const ROW_GAP = 6;
export const PAD = 8;
const STACK_LIMIT = 8;
const MAX_SUBS = 3;

export type Edge = readonly [number, number];

export interface WaveLane {
  key: number | null;
  cards: readonly WorkItem[];
}

export interface WaveInput {
  lanes: readonly WaveLane[];
  waves: ReadonlyMap<number, number>;
  edges: readonly Edge[];
  visible: (id: number) => boolean;
  showUnlinked: boolean;
}

export interface WaveColumn {
  wave: number | null;
  x: number;
  width: number;
  subs: number;
  count: number;
}

export interface LaneBox {
  lane: number;
  top: number;
  height: number;
  count: number;
}

export interface WaveLayout {
  columns: WaveColumn[];
  lanes: LaneBox[];
  cards: Map<number, { x: number; y: number }>;
  width: number;
  height: number;
  unlinked: number;
  hiddenUnlinked: number;
}

export function linkedIds(edges: readonly Edge[]): Set<number> {
  const s = new Set<number>();
  for (const [a, b] of edges) {
    s.add(a);
    s.add(b);
  }
  return s;
}

export function layoutWaves(input: WaveInput): WaveLayout {
  const linked = linkedIds(input.edges);
  const all = input.lanes.flatMap((l) => l.cards);
  const loose = all.filter((c) => !linked.has(c.id));
  const unlinked = loose.length;
  const hiddenUnlinked = input.showUnlinked ? 0 : loose.filter((c) => input.visible(c.id)).length;
  const shown = (c: WorkItem): boolean => (input.showUnlinked || linked.has(c.id)) && input.visible(c.id);

  let nWaves = 0;
  for (const w of input.waves.values()) nWaves = Math.max(nWaves, w + 1);
  const colOf = (id: number): number => input.waves.get(id) ?? nWaves;
  const nCols = nWaves + 1;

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
      // Infinity - Infinity is NaN, which is falsy: ties fall through to the backlog order.
      keyed.sort((a, b) => a.k - b.k || byBacklog(a.c, b.c));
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

  return { columns, lanes, cards, width, height: top, unlinked, hiddenUnlinked };
}
