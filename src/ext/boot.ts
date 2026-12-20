import { toAppError } from '../api/client';
import { createStore } from '../state/store';
import { banner } from '../views/shared/dom';
import { autoRefresh, mountShell, onMapData, start, type ShellOptions } from '../views/shell/shell';
import { mountWorkspace, type Workspace } from '../views/workspace';
import { bridgeError, type WasmBridge } from './bridge';
import { createExtClient, type ExtClientDeps } from './extClient';
import { redact } from './safety';
import { connectHost, type ExtSdk } from './sdk';
import { browserThemeEnv, followHostTheme } from './theme';

/** Refresh in the background this often while the hub is open (read-only requests), as on the desktop. */
export const AUTO_REFRESH_MS = 5 * 60 * 1000;

export interface BootOptions {
  /** The SDK: `hostSdk` in the hub, a fake in the dev page. */
  sdk: ExtSdk;
  /** Loads and starts the wasm module. Started at once, in parallel with the host handshake. */
  loadBridge: () => Promise<WasmBridge>;
  /** Where the shell mounts (`#app`). */
  root: HTMLElement;
  /** Overrides for the client (the dev page sets `pageProtocol`). */
  client?: Pick<ExtClientDeps, 'themeStorage' | 'now' | 'pageProtocol' | 'cache'>;
}

function fatal(root: HTMLElement, text: string): void {
  root.replaceChildren(banner('error', text));
}

/**
 * Starts the extension page: host handshake (`connectHost`), the wasm bridge, the client, the
 * host theme, then the shared shell in extension mode with the workspace and auto-refresh.
 * Failures before the shell is up are shown in `root` (redacted); it never throws.
 */
export async function bootExtension(opts: BootOptions): Promise<void> {
  const { sdk, root } = opts;
  const bridgeLoad = opts.loadBridge();
  // Seen below; this only keeps a load failure during the handshake from being reported as unhandled.
  bridgeLoad.catch(() => undefined);

  let host;
  try {
    host = await connectHost(sdk);
  } catch (e) {
    fatal(root, `adomap could not start: ${redact(toAppError(e).message)}`);
    return;
  }
  let bridge: WasmBridge;
  try {
    bridge = await bridgeLoad;
  } catch (e) {
    fatal(root, `adomap could not load its module: ${bridgeError(e).message}`);
    return;
  }

  const client = createExtClient({ sdk, bridge, host, ...opts.client });
  followHostTheme(browserThemeEnv(), client.theme);
  const store = createStore(client);
  const shell: ShellOptions = {
    store,
    mode: 'extension',
    profileMeta: () => client.profileMeta(),
    cacheState: () => client.cacheState(),
  };

  mountShell(root, shell);
  let workspace: Workspace | null = null;
  onMapData((snapshot, profile) => {
    const container = document.getElementById('map-root');
    if (!container || !snapshot.data) return;
    workspace ??= mountWorkspace(container, store);
    workspace.update(snapshot.data, profile, snapshot.fetched_at);
  });
  await start(shell);
  autoRefresh(store, AUTO_REFRESH_MS);
}
