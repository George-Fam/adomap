import { tauriClient } from './api/commands';
import { createStore } from './state/store';
import { autoRefresh, mountShell, onMapData, start, type ShellOptions } from './views/shell/shell';
import { useHostFiles } from './views/shared/exportActions';
import { mountWorkspace, type Workspace } from './views/workspace';
import './styles/index.css';
import './styles/settings.css';

/** Refresh in the background this often while the window is open (read-only requests). */
const AUTO_REFRESH_MS = 5 * 60 * 1000;

/** Desktop entry: the Tauri host. The only module that imports `api/commands` (Tauri). */
const store = createStore(tauriClient, { hostLearnsProjects: true });
const shell: ShellOptions = { store, mode: 'desktop' };
// Exports go through the app's own Save dialog: the WebView saves no downloaded Blob.
useHostFiles(tauriClient);

const root = document.getElementById('app');
if (root) {
  mountShell(root, shell);
  let workspace: Workspace | null = null;
  onMapData((snapshot, profile) => {
    const container = document.getElementById('map-root');
    if (!container || !snapshot.data) return;
    workspace ??= mountWorkspace(container, store);
    workspace.update(snapshot.data, profile, snapshot.fetched_at);
  });
  void start(shell);
  autoRefresh(store, AUTO_REFRESH_MS);
}
