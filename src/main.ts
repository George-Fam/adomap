import { tauriClient } from './api/commands';
import { createStore } from './state/store';
import { mountApp } from './views/app/app';
import { autoRefresh, start, type ShellOptions } from './views/shell/shell';
import { setHostFiles } from './views/shared/exportActions';
import './styles/index.css';
import './styles/settings.css';

const AUTO_REFRESH_MS = 5 * 60 * 1000;

const store = createStore(tauriClient, { hostLearnsProjects: true });
const shell: ShellOptions = { store, mode: 'desktop' };
// Exports go through the app's own Save dialog: the WebView saves no downloaded Blob.
setHostFiles(tauriClient);

const root = document.getElementById('app');
if (root) {
  mountApp(root, shell);
  void start(shell);
  autoRefresh(store, AUTO_REFRESH_MS);
  window.addEventListener('focus', () => void store.recheck());
}
