import { buildMap } from './domain/mapModel';
import { store } from './state/store';
import { renderMap } from './views/map';
import { mountShell, onMapData, start } from './views/shell/shell';
import './styles/index.css';
import './styles/settings.css';

const root = document.getElementById('app');
if (root) {
  mountShell(root);
  onMapData((snapshot, profile) => {
    const container = document.getElementById('map-root');
    if (!container || !snapshot.data) return;
    const model = buildMap(snapshot.data, profile, store.get().options);
    renderMap(container, model, profile, { openItem: (id) => void store.openItem(id) });
  });
  void start();
}
