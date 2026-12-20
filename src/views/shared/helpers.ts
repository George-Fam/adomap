import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { chain, isBlocked, linksOf } from '../../domain/workspace';
import { h } from './dom';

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

/** Horizontal cubic Bezier SVG path from `(x1, y1)` to `(x2, y2)` with horizontal handle `dx`. */
export function cubicPath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  dx = Math.max(24, Math.abs(x2 - x1) / 2),
): string {
  return `M${r(x1)} ${r(y1)} C${r(x1 + dx)} ${r(y1)} ${r(x2 - dx)} ${r(y2)} ${r(x2)} ${r(y2)}`;
}

/** SVG path from the right edge of `from` to the left edge of `to` (a cubic curve). */
export function arrowPath(from: Box, to: Box): string {
  return cubicPath(from.left + from.width, from.top + from.height / 2, to.left, to.top + to.height / 2);
}

/** State-category and blocked CSS classes for a work item (`s-<category>` and optional `is-blocked`). */
export function stateClasses(item: WorkItem, profile: Profile): string[] {
  const cls = [`s-${item.state_category}`];
  if (isBlocked(item, profile)) cls.push('is-blocked');
  return cls;
}

/** A state `<span>` carrying `baseClass`, `s-<category>`, and optional `is-blocked`. */
export function stateChip(item: WorkItem, profile: Profile, baseClass: string): HTMLSpanElement {
  return h('span', { class: `${baseClass} ${stateClasses(item, profile).join(' ')}` }, item.state);
}

function r(n: number): number {
  return Math.round(n * 10) / 10;
}

/** `#rrggbb` for a server colour ("FF7B00"), or null when it is not a 6-digit hex value. */
export function hexColor(c: string): string | null {
  const v = c.replace(/^#/, '');
  return /^[0-9a-fA-F]{6}$/.test(v) ? `#${v}` : null;
}
