import { createContext, useContext, useSyncExternalStore } from 'react';
import type { AppState, Store } from '../../state/store';
import type { AppHost } from './host';

export const HostContext = createContext<AppHost | null>(null);

export function useHost(): AppHost {
  const host = useContext(HostContext);
  if (!host) throw new Error('useHost outside <App>');
  return host;
}

export function useStore(): Store {
  return useHost().store;
}

// select must return a stable reference or primitive (useSyncExternalStore loops on fresh objects/arrays).
export function useAppState(): AppState;
export function useAppState<T>(select: (state: AppState) => T): T;
export function useAppState<T>(select?: (state: AppState) => T): AppState | T {
  const store = useStore();
  const get = (): AppState | T => (select ? select(store.get()) : store.get());
  return useSyncExternalStore(store.subscribe, get);
}
