import { useSyncExternalStore, type ReactNode } from 'react';

export interface AppSlot {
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

export function appSlotsOpen(): boolean {
  return slots.length > 0;
}

export function useAppSlotsOpen(): boolean {
  return useSyncExternalStore(subscribe, appSlotsOpen);
}

export function AppOutlets() {
  const all = useSyncExternalStore(subscribe, () => slots);
  return all.map((s) => <Keyed key={s.key}>{s.node}</Keyed>);
}

function Keyed({ children }: { children: ReactNode }) {
  return children;
}
