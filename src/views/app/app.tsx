import { AriaLiveAnnouncer, FluentProvider } from '@fluentui/react-components';
import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import '../../styles/app.css';
import '../../styles/fluent.css';
import { useFluentTheme, useThemeVariables } from '../shared/theme';
import { ShellRoot } from '../shell/root';
import { AppOutlets } from './outlet';
import { HostContext } from './hooks';
import type { AppHost } from './host';

export function AppProviders({ host, children }: { host: AppHost; children: ReactNode }) {
  const { theme, variant } = useFluentTheme(host.mode ?? 'desktop');
  useThemeVariables(theme, variant);
  return (
    <HostContext value={host}>
      <FluentProvider theme={theme}>
        {/* Fluent's message bars announce themselves through it. */}
        <AriaLiveAnnouncer>{children}</AriaLiveAnnouncer>
      </FluentProvider>
    </HostContext>
  );
}

export function App({ host }: { host: AppHost }) {
  return (
    <AppProviders host={host}>
      <ShellRoot />
      <AppOutlets />
    </AppProviders>
  );
}

// Call once: mounts the page's single React root.
export function mountApp(root: HTMLElement, host: AppHost): void {
  createRoot(root).render(
    <StrictMode>
      <App host={host} />
    </StrictMode>,
  );
}
