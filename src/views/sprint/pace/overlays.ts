/**
 * The burndown's overlays, off until asked for: the usual sprint's line, the scope line with its
 * markers, and the per-day bars. One choice for the session, like the "Working days only" one in
 * `days.ts`; the burndown follows a change.
 */
export type Overlay = 'usual' | 'scope' | 'per_day';

const on = new Set<Overlay>();
const listeners = new Set<(overlay: Overlay) => void>();

export function overlaysChoice(): ReadonlySet<Overlay> {
  return on;
}

/** Sets the overlays that are on (a project's remembered ones; unknown names are left out). Tells no one. */
export function setOverlaysChoice(names: readonly string[]): void {
  on.clear();
  for (const n of names) if (n === 'usual' || n === 'scope' || n === 'per_day') on.add(n);
}

/** Turns an overlay on or off and tells the burndown. */
export function toggleOverlay(overlay: Overlay): void {
  if (!on.delete(overlay)) on.add(overlay);
  for (const l of [...listeners]) l(overlay);
}

/** Calls `listener` with the overlay that changed; returns the way to stop. */
export function onOverlaysChange(listener: (overlay: Overlay) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
