import { chain, linksOf } from '../../domain/workspace';

export type Edge = readonly [predecessor: number, successor: number];

/** All cards reachable from `id` following edges forwards and backwards (itself included). */
export function dependencyChain(id: number, edges: readonly Edge[]): Set<number> {
  const c = chain(id, linksOf(edges));
  return new Set([id, ...c.upstream, ...c.downstream]);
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
