import { getState, toAppError } from './api/commands';
import { buildForest } from './domain/hierarchy';
import './styles/index.css';

/** Placeholder shell: shows what the backend knows. The map, table and settings dialog come in later phases. */
async function start(root: HTMLElement): Promise<void> {
  const main = document.createElement('main');
  const title = document.createElement('h1');
  title.textContent = 'adomap';
  const status = document.createElement('p');
  status.className = 'muted';
  main.append(title, status);
  root.append(main);
  try {
    const state = await getState();
    if (state.settings === null) {
      status.textContent = 'Not configured yet. The settings dialog is not built yet (see docs/PLAN.md).';
    } else {
      const count = state.data?.items.length ?? 0;
      const epics = state.data ? buildForest(state.data.items).length : 0;
      status.textContent = `${state.settings.server_url} / ${state.settings.project}: ${count} items cached, ${epics} root(s).`;
    }
  } catch (e) {
    status.className = 'error';
    status.textContent = toAppError(e).message;
  }
}

const root = document.getElementById('app');
if (root) void start(root);
