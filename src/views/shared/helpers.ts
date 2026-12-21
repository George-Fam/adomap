import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { chain, isBlocked, linksOf } from '../../domain/workspace';

export type Edge = readonly [predecessor: number, successor: number];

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

export function cubicPath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  dx = Math.max(24, Math.abs(x2 - x1) / 2),
): string {
  return `M${r(x1)} ${r(y1)} C${r(x1 + dx)} ${r(y1)} ${r(x2 - dx)} ${r(y2)} ${r(x2)} ${r(y2)}`;
}

export function arrowPath(from: Box, to: Box): string {
  return cubicPath(from.left + from.width, from.top + from.height / 2, to.left, to.top + to.height / 2);
}

export function stateClasses(item: WorkItem, profile: Profile): string[] {
  const cls = [`s-${item.state_category}`];
  if (isBlocked(item, profile)) cls.push('is-blocked');
  return cls;
}

function r(n: number): number {
  return Math.round(n * 10) / 10;
}

export function hexColor(c: string): string | null {
  const v = c.replace(/^#/, '');
  return /^[0-9a-fA-F]{6}$/.test(v) ? `#${v}` : null;
}
