import type { AppSnapshot } from './api/generated/AppSnapshot';
import type { Profile } from './api/generated/Profile';
import { buildMap } from './domain/mapModel';
import { levelOptions, loadLevelPrefs, saveLevelPrefs } from './state/mapPrefs';
import { store } from './state/store';
import { renderMap } from './views/map';
import { mountShell, onMapData, start } from './views/shell/shell';
import './styles/index.css';
import './styles/settings.css';

const root = document.getElementById('app');
if (root) {
  mountShell(root);
  const draw = (snapshot: AppSnapshot, profile: Profile): void => {
    const container = document.getElementById('map-root');
    if (!container || !snapshot.data) return;
    const model = buildMap(snapshot.data, profile, levelOptions(profile, loadLevelPrefs()));
    renderMap(container, model, profile, {
      openItem: (id) => void store.openItem(id),
      setLevels: (group, card) => {
        saveLevelPrefs({ group: profile.levels[group]?.name, card: profile.levels[card]?.name });
        draw(snapshot, profile);
      },
    });
  };
  onMapData(draw);
  void start();
}
