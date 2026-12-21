import { useSyncExternalStore, type ReactNode } from 'react';

/** What `mountInApp` returns. */
export interface AppSlot {
  /** Unmounts it. */
  remove(): void;
}

interface Slot {
  key: number;
  node: ReactNode;
}

let slots: readonly Slot[] = [];
let nextKey = 0;
const listeners = new Set<() => void>();

function setSlots(next: readonly Slot[]): void {
  slots = next;
  for (const l of [...listeners]) l();
}

/**
 * Renders `node` at the end of the app's React root, under its providers (theme, host, store): a
 * Fluent `Dialog`, which portals itself, opened from imperative code (`openSettings(...)`). Renders
 * on the next React commit, not synchronously; nothing renders on a page without `mountApp`.
 */
export function mountInApp(node: ReactNode): AppSlot {
  const key = nextKey++;
  setSlots([...slots, { key, node }]);
  return {
    remove() {
      setSlots(slots.filter((s) => s.key !== key));
    },
  };
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** Whether anything opened with `mountInApp` (a dialog) is open; follows its opening and closing. */
export function useAppSlotsOpen(): boolean {
  return useSyncExternalStore(subscribe, () => slots.length > 0);
}

/** Where `mountInApp` content renders. Once, inside the providers (`App`). */
export function AppOutlets() {
  const all = useSyncExternalStore(subscribe, () => slots);
  return all.map((s) => <Keyed key={s.key}>{s.node}</Keyed>);
}

function Keyed({ children }: { children: ReactNode }) {
  return children;
}
