export type Overlay = 'usual' | 'scope' | 'per_day';

export function parseOverlays(names: readonly string[] | undefined): Set<Overlay> {
  const out = new Set<Overlay>();
  for (const n of names ?? []) if (n === 'usual' || n === 'scope' || n === 'per_day') out.add(n);
  return out;
}
