import { store } from './state/store';
import { mountShell, onMapData, start } from './views/shell/shell';
import { mountWorkspace, type Workspace } from './views/workspace';
import './styles/index.css';
import './styles/settings.css';

/** Refresh in the background this often while the window is open (read-only requests). */
const AUTO_REFRESH_MS = 5 * 60 * 1000;

const root = document.getElementById('app');
if (root) {
  mountShell(root);
  let workspace: Workspace | null = null;
  onMapData((snapshot, profile) => {
    const container = document.getElementById('map-root');
    if (!container || !snapshot.data) return;
    workspace ??= mountWorkspace(container, (id) => void store.openItem(id));
    workspace.update(snapshot.data, profile);
  });
  void start();
  setInterval(() => {
    const { snapshot, busy } = store.get();
    if (busy || document.querySelector('dialog[open]')) return;
    if (snapshot?.settings && snapshot.profile && snapshot.has_token) void store.refresh();
  }, AUTO_REFRESH_MS);
}
