import type { WorkItem } from '../../api/generated/WorkItem';

export type Edge = readonly [predecessor: number, successor: number];

export interface Filters {
  query: string;
  showClosed: boolean;
}

/** True when the card passes the text search (title or id) and the completed/removed toggle. */
export function matchesFilters(item: WorkItem, f: Filters): boolean {
  if (!f.showClosed && (item.state_category === 'completed' || item.state_category === 'removed')) return false;
  const q = f.query.trim().toLowerCase();
  if (q === '') return true;
  const q2 = q.startsWith('#') ? q.slice(1) : q;
  return item.title.toLowerCase().includes(q) || String(item.id).includes(q2);
}

/** All cards reachable from `id` following edges forwards and backwards (itself included). */
export function dependencyChain(id: number, edges: readonly Edge[]): Set<number> {
  const out = new Set<number>([id]);
  for (const dir of [0, 1] as const) {
    const next = new Map<number, number[]>();
    for (const e of edges) {
      const from = dir === 0 ? e[0] : e[1];
      const to = dir === 0 ? e[1] : e[0];
      next.set(from, [...(next.get(from) ?? []), to]);
    }
    const stack = [id];
    while (stack.length > 0) {
      const cur = stack.pop() as number;
      for (const n of next.get(cur) ?? []) {
        if (!out.has(n)) {
          out.add(n);
          stack.push(n);
        }
      }
    }
  }
  return out;
}

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** SVG path from the right edge of `from` to the left edge of `to` (a cubic curve). */
export function arrowPath(from: Box, to: Box): string {
  const x1 = from.left + from.width;
  const y1 = from.top + from.height / 2;
  const x2 = to.left;
  const y2 = to.top + to.height / 2;
  const dx = Math.max(24, Math.abs(x2 - x1) / 2);
  return `M${r(x1)} ${r(y1)} C${r(x1 + dx)} ${r(y1)} ${r(x2 - dx)} ${r(y2)} ${r(x2)} ${r(y2)}`;
}

function r(n: number): number {
  return Math.round(n * 10) / 10;
}

/** `#rrggbb` for a server colour ("FF7B00"), or null when it is not a 6-digit hex value. */
export function hexColor(c: string): string | null {
  const v = c.replace(/^#/, '');
  return /^[0-9a-fA-F]{6}$/.test(v) ? `#${v}` : null;
}
