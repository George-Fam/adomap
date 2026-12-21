import { createContext, useContext, useSyncExternalStore } from 'react';
import type { AppState, Store } from '../../state/store';
import type { AppHost } from './host';

/** The host the page was started with (`mountApp`): the store, the mode and the host callbacks. */
export const HostContext = createContext<AppHost | null>(null);

export function useHost(): AppHost {
  const host = useContext(HostContext);
  if (!host) throw new Error('useHost outside <App>');
  return host;
}

export function useStore(): Store {
  return useHost().store;
}

/**
 * The store's state, rendering again on every change. With `select`, only when the selected value
 * changes: return a part of the state or a primitive, never a new object or array.
 */
export function useAppState(): AppState;
export function useAppState<T>(select: (state: AppState) => T): T;
export function useAppState<T>(select?: (state: AppState) => T): AppState | T {
  const store = useStore();
  const get = (): AppState | T => (select ? select(store.get()) : store.get());
  return useSyncExternalStore(store.subscribe, get);
}
