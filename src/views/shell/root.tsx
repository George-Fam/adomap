import { useEffect, useRef } from 'react';
import { useHost } from '../app/hooks';
import { mountLegacyShell } from './legacy';

/** The page under the providers: the header, the banners and the workspace. */
export function ShellRoot() {
  const host = useHost();
  const ref = useRef<HTMLDivElement>(null);
  // Transition only: the imperative shell and workspace, drawn once into an element React leaves empty.
  useEffect(() => {
    if (ref.current) mountLegacyShell(ref.current, host);
  }, [host]);
  return <div ref={ref} className="legacy-island" />;
}
