import { createContext, useContext } from 'react';
import type { AppHost } from './host';

/** The host the page was started with (`mountApp`): the store, the mode and the host callbacks. */
export const HostContext = createContext<AppHost | null>(null);

export function useHost(): AppHost {
  const host = useContext(HostContext);
  if (!host) throw new Error('useHost outside <App>');
  return host;
}
