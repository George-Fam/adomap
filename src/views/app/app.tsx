import { FluentProvider } from '@fluentui/react-components';
import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import '../../styles/app.css';
import '../../styles/fluent.css';
import { useFluentTheme, useThemeVariables } from '../shared/theme';
import { ShellRoot } from '../shell/root';
import { AppOutlets } from './outlet';
import { HostContext } from './hooks';
import type { AppHost } from './host';

/** The providers every React subtree of the page sits under: the host and its store, the Fluent theme. */
export function AppProviders({ host, children }: { host: AppHost; children: ReactNode }) {
  const { theme, variant } = useFluentTheme(host.mode ?? 'desktop');
  useThemeVariables(theme, variant);
  return (
    <HostContext value={host}>
      <FluentProvider theme={theme}>{children}</FluentProvider>
    </HostContext>
  );
}

/** The page: the shell (header, banners, workspace) and the dialogs opened imperatively (`mountInApp`). */
export function App({ host }: { host: AppHost }) {
  return (
    <AppProviders host={host}>
      <ShellRoot />
      <AppOutlets />
    </AppProviders>
  );
}

/** Mounts the page into `root` (`#app`). The page's one React root: call once. */
export function mountApp(root: HTMLElement, host: AppHost): void {
  createRoot(root).render(
    <StrictMode>
      <App host={host} />
    </StrictMode>,
  );
}
