/**
 * The burndown's overlays, off until asked for: the usual sprint's line, the scope line with its
 * markers, and the per-day bars.
 */
export type Overlay = 'usual' | 'scope' | 'per_day';

export function parseOverlays(names: readonly string[] | undefined): Set<Overlay> {
  const out = new Set<Overlay>();
  for (const n of names ?? []) if (n === 'usual' || n === 'scope' || n === 'per_day') out.add(n);
  return out;
}
