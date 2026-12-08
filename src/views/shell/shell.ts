import type { AppError } from '../../api/generated/AppError';
import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { Profile } from '../../api/generated/Profile';
import type { Theme } from '../../api/generated/Theme';
import type { AppState, Store } from '../../state/store';
import { openProfile } from '../profile/profileView';
import { openSettings } from '../settings/settingsDialog';
import { banner, button, h } from '../shared/dom';

/**
 * Where the page runs. `desktop`: the Tauri app, which owns the connection and the token.
 * `extension`: the Azure DevOps web extension, whose host provides the connection and the
 * token, so the connection and token controls (server URL, PAT, CA certificate, ...) are
 * hidden. Refresh, Profile and the theme work the same in both. An extension `Client` reports
 * `has_token: true` while the host can issue a token.
 */
export type HostMode = 'desktop' | 'extension';

export interface ShellOptions {
  /** The store over the host's `Client`. */
  store: Store;
  /** Default `desktop`. */
  mode?: HostMode;
}

type MapDataListener = (snapshot: AppSnapshot, profile: Profile) => void;
const mapListeners: MapDataListener[] = [];

/**
 * Hook for the views: `cb` runs whenever the data or the profile changes and both exist.
 * `main.ts` registers a callback that mounts the workspace into `#map-root`, which is hidden
 * while either is missing.
 */
export function onMapData(cb: MapDataListener): void {
  mapListeners.push(cb);
}

/** Mirrors the chosen theme into the local copy `public/theme.js` reads before first paint. */
export function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  try {
    if (theme === 'system') {
      delete root.dataset.theme;
      localStorage.removeItem('adomap.theme');
    } else {
      root.dataset.theme = theme;
      localStorage.setItem('adomap.theme', theme);
    }
  } catch {
    /* storage unavailable: the attribute alone applies for this session */
  }
}

function hint(e: AppError, mode: HostMode): string {
  // The token, certificate and credentials hints point to desktop-only settings.
  if (mode === 'extension' && e.code !== 'no_profile' && e.code !== 'blocked') return '';
  switch (e.code) {
    case 'no_token':
      return 'No token stored. Open Settings to add one.';
    case 'no_profile':
      return 'No process profile yet. Open Profile to detect or load one.';
    case 'tls':
      return 'The server certificate was not trusted. Add its CA in Settings.';
    case 'auth':
      return 'The server rejected the credentials. Check the token in Settings.';
    case 'blocked':
      return 'The request was blocked by the read-only allowlist.';
    default:
      return '';
  }
}

export function mountShell(root: HTMLElement, options: ShellOptions): void {
  const { store } = options;
  const desktop = (options.mode ?? 'desktop') === 'desktop';
  const title = h('h1', {}, 'adomap');
  const project = h('span', { class: 'project' });
  const fetched = h('span', { class: 'muted fetched' });
  const refreshBtn = button('Refresh', () => void doRefresh(), 'primary');
  const header = h(
    'header',
    { class: 'bar' },
    title,
    project,
    fetched,
    h(
      'div',
      { class: 'bar-actions' },
      refreshBtn,
      button('Profile', () => openProfile(store)),
      button('Settings', () => openSettings(store, { required: false, connection: desktop })),
    ),
  );
  const banners = h('div', { class: 'banners' });
  const empty = h('p', { class: 'empty muted' });
  const mapRoot = h('section', { id: 'map-root', 'aria-label': 'Work item map' });
  root.append(header, banners, empty, mapRoot);

  async function doRefresh(): Promise<void> {
    await store.refresh();
    const e = store.get().error;
    if (e?.code === 'no_token' && desktop) openSettings(store, { required: false });
    else if (e?.code === 'no_profile') openProfile(store);
  }

  let lastData: unknown;
  let lastProfile: unknown;
  let lastTheme: Theme | undefined;

  function render(st: AppState): void {
    const snap = st.snapshot;
    project.textContent = snap?.settings ? snap.settings.project : '';
    fetched.textContent = snap?.fetched_at ? `Fetched ${new Date(snap.fetched_at * 1000).toLocaleString()}` : '';
    refreshBtn.disabled = st.busy || !snap?.settings;
    refreshBtn.textContent = st.busy ? 'Working…' : 'Refresh';

    banners.replaceChildren();
    // While a dialog is open it shows the error itself.
    if (st.error && !document.querySelector('dialog[open]')) {
      const extra = hint(st.error, desktop ? 'desktop' : 'extension');
      banners.append(banner('error', extra ? `${st.error.message} ${extra}` : st.error.message));
    }
    for (const w of snap?.data?.warnings ?? []) banners.append(banner('warning', w));

    if (snap?.settings && snap.settings.theme !== lastTheme) {
      lastTheme = snap.settings.theme;
      applyTheme(lastTheme);
    }

    if (!snap) empty.textContent = 'Loading…';
    else if (!snap.settings) empty.textContent = 'Not configured yet.';
    else if (!snap.profile) empty.textContent = 'No process profile yet. Open Profile to set one up.';
    else if (!snap.data) empty.textContent = 'No data yet. Press Refresh.';
    else empty.textContent = '';
    empty.hidden = empty.textContent === '';

    // Without data or a profile (new project, new profile) the old workspace must not stay
    // on screen. Forgetting what was drawn makes the next data render again.
    const drawable = !!(snap?.data && snap.profile);
    mapRoot.hidden = !drawable;
    if (!drawable) {
      lastData = undefined;
      lastProfile = undefined;
    } else if (snap?.data && snap.profile && (snap.data !== lastData || snap.profile !== lastProfile)) {
      lastData = snap.data;
      lastProfile = snap.profile;
      for (const cb of mapListeners) cb(snap, snap.profile);
    }
  }
  store.subscribe(render);
  render(store.get());
}

/**
 * First-launch flow: settings, then profile, then data. In extension mode the host provides
 * the settings, so the connection dialog is never forced open.
 */
export async function start(options: ShellOptions): Promise<void> {
  const { store } = options;
  const desktop = (options.mode ?? 'desktop') === 'desktop';
  await store.load();
  const snap = store.get().snapshot;
  if (!snap) return;
  if (!snap.settings) {
    if (desktop) openSettings(store, { required: true, onSaved: () => void afterSettings(store) });
    return;
  }
  if (!snap.profile) openProfile(store, { onSaved: () => void store.refresh() });
  else if (!snap.data && snap.has_token) await store.refresh();
}

async function afterSettings(store: Store): Promise<void> {
  const snap = store.get().snapshot;
  if (snap && !snap.profile && snap.has_token) openProfile(store, { onSaved: () => void store.refresh() });
  else if (snap?.profile && snap.has_token) await store.refresh();
}
