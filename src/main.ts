import { tauriClient } from './api/commands';
import { createStore } from './state/store';
import { mountShell, onMapData, start, type ShellOptions } from './views/shell/shell';
import { mountWorkspace, type Workspace } from './views/workspace';
import './styles/index.css';
import './styles/settings.css';

/** Refresh in the background this often while the window is open (read-only requests). */
const AUTO_REFRESH_MS = 5 * 60 * 1000;

/** Desktop entry: the Tauri host. The only module that imports `api/commands` (Tauri). */
const store = createStore(tauriClient);
const shell: ShellOptions = { store, mode: 'desktop' };

const root = document.getElementById('app');
if (root) {
  mountShell(root, shell);
  let workspace: Workspace | null = null;
  onMapData((snapshot, profile) => {
    const container = document.getElementById('map-root');
    if (!container || !snapshot.data) return;
    workspace ??= mountWorkspace(container, (id) => void store.openItem(id));
    workspace.update(snapshot.data, profile);
  });
  void start(shell);
  setInterval(() => {
    const { snapshot, busy } = store.get();
    if (busy || document.querySelector('dialog[open]')) return;
    if (snapshot?.settings && snapshot.profile && snapshot.has_token) void store.refresh();
  }, AUTO_REFRESH_MS);
}
