import { toAppError } from '../api/client';
import { createStore } from '../state/store';
import { banner } from '../views/shared/dom';
import { mountApp } from '../views/app/app';
import { autoRefresh, start, type ShellOptions } from '../views/shell/shell';
import { loadRememberedView } from '../views/workspace/parts';
import { bridgeError, type WasmBridge } from './bridge';
import { createExtClient, type ExtClientDeps } from './extClient';
import { redact } from './safety';
import { connectHost, type ExtSdk } from './sdk';
import { browserThemeEnv, followHostTheme } from './theme';

export const AUTO_REFRESH_MS = 5 * 60 * 1000;

export interface BootOptions {
  sdk: ExtSdk;
  loadBridge: () => Promise<WasmBridge>;
  root: HTMLElement;
  client?: Pick<ExtClientDeps, 'themeStorage' | 'now' | 'pageProtocol' | 'cache'>;
}

function fatal(root: HTMLElement, text: string): void {
  root.replaceChildren(banner('error', text));
}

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
  loadRememberedView(host.projectId);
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

  mountApp(root, shell);
  await start(shell);
  // A fresh cache skips refresh, which would otherwise return the notice.
  const notice = client.takeNotice();
  if (notice) store.notify(notice);
  autoRefresh(store, AUTO_REFRESH_MS);
}
