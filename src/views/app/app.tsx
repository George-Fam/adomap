import { createRoot } from 'react-dom/client';
import '../../styles/app.css';
import { ShellRoot } from '../shell/root';
import { HostContext } from './hooks';
import type { AppHost } from './host';

/** The page: the shell (header, banners, workspace). */
export function App({ host }: { host: AppHost }) {
  return (
    <HostContext value={host}>
      <ShellRoot />
    </HostContext>
  );
}

/** Mounts the page into `root` (`#app`). The page's one React root: call once. */
export function mountApp(root: HTMLElement, host: AppHost): void {
  createRoot(root).render(<App host={host} />);
}
