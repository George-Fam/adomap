import type { AppError } from '../../api/generated/AppError';
import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { Profile } from '../../api/generated/Profile';
import type { Theme } from '../../api/generated/Theme';
import { redetectFields, redetectText } from '../../domain/profileUpgrade';
import { activeProject } from '../../domain/settings';
import { createRedetectMemory } from '../../state/projectPrefs';
import type { AppState, Store } from '../../state/store';
import { openProfile, type ProfileOptions, type SavedInfo } from '../profile/profileView';
import { openProjects } from '../projects/projectsDialog';
import { scopeSwitch } from '../projects/scope';
import { projectSwitcher } from '../projects/switcher';
import { openSettings } from '../settings/settingsDialog';
import { banner, button, h } from '../shared/dom';
import { fetchedLabel } from './fetched';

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
  /**
   * Who saved the profile last, for the profile editor ("Last saved by ..."). The web
   * extension passes its shared profile's author; the desktop leaves it unset.
   */
  profileMeta?: () => SavedInfo | null;
  /**
   * Whether the data shown is a cached snapshot (marked "(cached)" next to the fetch time), and
   * whether it is old enough to refresh at once on start. The web extension passes its client's.
   */
  cacheState?: () => { cached: boolean; stale: boolean };
}

/** Profile dialog options from the shell options, plus `onSaved`. */
function profileOptions(options: ShellOptions, onSaved?: () => void): ProfileOptions {
  return { onSaved, savedInfo: options.profileMeta };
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

/** Whether the desktop app signs in with Entra ID: its `no_token` errors say how to sign in. */
function signsInWithEntra(snap: AppSnapshot | null | undefined): boolean {
  return snap?.settings?.connection.auth === 'entra';
}

/** Whether the desktop app signs in with Entra ID and has no sign-in kept: sign-in comes first. */
function needsEntraSignIn(snap: AppSnapshot | null | undefined): boolean {
  return signsInWithEntra(snap) && !snap?.has_token;
}

function hint(e: AppError, mode: HostMode, entra: boolean): string {
  // The token, certificate and credentials hints point to desktop-only settings. The extension's
  // `blocked` errors (origin check, allowlist) say what happened themselves: shown as they are.
  if (mode === 'extension' && e.code !== 'no_profile') return '';
  switch (e.code) {
    case 'no_token':
      // Entra ID: the message itself says how to sign in (the banner offers the browser sign-in).
      return entra ? '' : 'No token stored. Open Settings to add one.';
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
  // The extension sits under Azure DevOps's breadcrumb, which names the project: no visible title (#138).
  // The breadcrumb is in Azure DevOps's page, not in this frame, so the frame keeps a heading for screen readers.
  const title = desktop ? h('h1', {}, 'adomap') : h('h1', { class: 'sr-only' }, 'adomap');
  const project = h('span', { class: 'project', hidden: !desktop });
  // Desktop: several projects are tracked, one is shown. The web extension stays on its own.
  const switcher = desktop ? projectSwitcher(store) : null;
  // The active project's scope, the whole project or one team (the extension keeps it per user).
  const scope = scopeSwitch(store);
  const fetched = fetchedLabel();
  const refreshBtn = button('Refresh', () => void doRefresh(), 'primary');
  const header = h(
    'header',
    { class: 'bar' },
    title,
    project,
    switcher?.el,
    scope.el,
    fetched.el,
    h(
      'div',
      { class: 'bar-actions' },
      refreshBtn,
      desktop &&
        button('Projects', () => {
          if (store.get().snapshot?.settings)
            openProjects(store, { onActiveChanged: () => void afterSwitch(), onSaved: () => scope.forgetTeams() });
          else openSettings(store, { required: false });
        }),
      button('Profile', () => openProfile(store, profileOptions(options, afterProfileSave))),
      button('Settings', () => openSettings(store, { required: false, connection: desktop })),
    ),
  );
  const banners = h('div', { class: 'banners' });
  const redetect = createRedetectMemory();
  /** The presets, for the re-detect prompt: asked once, when there is a profile. Null until then or on failure. */
  let presets: Profile[] | null = null;
  let presetsAsked = false;
  const empty = h('p', { class: 'empty muted' });
  const mapRoot = h('section', { id: 'map-root', 'aria-label': 'Work item map' });
  root.append(header, banners, empty, mapRoot);

  /** After the Projects dialog made another project active: fetch it if it can be. */
  async function afterSwitch(): Promise<void> {
    const snap = store.get().snapshot;
    if (snap?.profile && snap.has_token) await store.refresh();
  }

  async function doRefresh(): Promise<void> {
    await store.refresh();
    const e = store.get().error;
    // Entra ID: the banner says how to sign in and offers the browser sign-in; Settings would hide it.
    if (e?.code === 'no_token' && desktop && !signsInWithEntra(store.get().snapshot))
      openSettings(store, { required: false });
    else if (e?.code === 'no_profile') openProfile(store, profileOptions(options, afterProfileSave));
  }

  /**
   * After "Save profile": the Refresh button's refresh, since the profile names what is fetched
   * (fields such as the blocked flag come from the server). Only with a profile and a token.
   */
  function afterProfileSave(): void {
    const snap = store.get().snapshot;
    if (snap?.profile && snap.has_token) void doRefresh();
  }

  /**
   * The prompt to re-detect a profile from an older version (`redetectFields`), unless dismissed
   * for this profile in this project. Its button opens the profile with a detection to review;
   * the profile changes only when the user saves it.
   */
  function redetectBanner(st: AppState): HTMLElement | null {
    const profile = st.snapshot?.profile;
    const projectId = activeProject(st.snapshot?.settings)?.id;
    if (!profile || !projectId) return null;
    if (!presetsAsked) {
      presetsAsked = true;
      void store.presets().then((p) => {
        if (!Array.isArray(p)) return;
        presets = p;
        render(store.get());
      });
    }
    if (!presets || redetect.isDismissed(projectId, profile.id)) return null;
    const fields = redetectFields(profile, presets);
    if (fields.length === 0) return null;
    const shown = banner('info', redetectText(fields));
    shown.classList.add('redetect');
    const detect = button('Detect process', () =>
      openProfile(store, {
        ...profileOptions(options, () => {
          // Saved after a detection from the prompt: a field still unset is one the server lacks
          // (or the user left out), so the prompt is not shown again for this profile.
          const after = store.get().snapshot;
          const pid = activeProject(after?.settings)?.id;
          if (after?.profile && pid && presets && redetectFields(after.profile, presets).length > 0)
            redetect.dismiss(pid, after.profile.id);
          if (after?.profile && after.has_token) void store.refresh();
        }),
        detect: true,
      }),
    );
    detect.disabled = st.busy;
    const close = h(
      'button',
      { type: 'button', class: 'banner-close', 'aria-label': 'Dismiss', title: 'Dismiss' },
      '×',
    );
    close.addEventListener('click', () => {
      redetect.dismiss(projectId, profile.id);
      render(store.get());
    });
    shown.append(' ', detect, close);
    return shown;
  }

  let lastData: unknown;
  let lastProfile: unknown;
  let lastTheme: Theme | undefined;

  function render(st: AppState): void {
    const snap = st.snapshot;
    const name = activeProject(snap?.settings)?.name ?? '';
    project.textContent = name;
    if (!desktop) title.textContent = name ? `adomap – ${name}` : 'adomap';
    switcher?.update(st);
    scope.update(st);
    // The switcher names the active project itself.
    project.hidden = !desktop || (!!switcher && !switcher.el.hidden);
    fetched.set(snap?.fetched_at ?? null, options.cacheState?.().cached ?? false);
    refreshBtn.disabled = st.busy || !snap?.settings;
    refreshBtn.textContent = st.busy ? 'Working…' : 'Refresh';

    banners.replaceChildren();
    // While a dialog is open it shows the error itself.
    if (st.error && !document.querySelector('dialog[open]')) {
      const entra = signsInWithEntra(snap);
      const extra = hint(st.error, desktop ? 'desktop' : 'extension', entra);
      const shown = banner('error', extra ? `${st.error.message} ${extra}` : st.error.message);
      // Entra ID with no sign-in (desktop): sign in in the browser from here, then the profile or the data.
      if (st.error.code === 'no_token' && desktop && entra && store.browserSignIn) {
        const signIn = button(
          'Sign in with Microsoft',
          () => void store.entraSignIn().then((ok) => (ok ? afterSettings(options) : undefined)),
          'primary',
        );
        signIn.disabled = st.busy;
        shown.append(' ', signIn);
      }
      banners.append(shown);
    }
    for (const w of [...(snap?.warnings ?? []), ...(snap?.data?.warnings ?? [])]) banners.append(banner('warning', w));
    if (st.notice) banners.append(banner('info', st.notice));
    const old = redetectBanner(st);
    if (old) banners.append(old);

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
 * First-launch flow: settings, then sign-in (Entra ID), then profile, then data. In extension
 * mode the host provides the settings, so the connection dialog is never forced open.
 */
export async function start(options: ShellOptions): Promise<void> {
  const { store } = options;
  const desktop = (options.mode ?? 'desktop') === 'desktop';
  await store.load();
  const snap = store.get().snapshot;
  if (!snap) return;
  if (!snap.settings) {
    if (desktop) openSettings(store, { required: true, onSaved: () => void afterSettings(options) });
    return;
  }
  // Entra ID without a sign-in: Settings, where Sign in with Microsoft leads on to the profile.
  if (desktop && needsEntraSignIn(snap)) {
    openSettings(store, { required: false, onSaved: () => void afterSettings(options) });
    return;
  }
  if (!snap.profile)
    openProfile(
      store,
      profileOptions(options, () => void store.refresh()),
    );
  else if ((!snap.data || options.cacheState?.().stale) && snap.has_token) await store.refresh();
}

async function afterSettings(options: ShellOptions): Promise<void> {
  const { store } = options;
  const snap = store.get().snapshot;
  if (snap && !snap.profile && snap.has_token)
    openProfile(
      store,
      profileOptions(options, () => void store.refresh()),
    );
  else if (snap?.profile && snap.has_token) await store.refresh();
}

/**
 * Refreshes the active project in the background every `ms` while the page is open (read-only
 * requests); the other tracked projects are fetched when they are switched to. Skips a
 * tick while busy, while a dialog is open, or before there are settings, a profile and a token.
 * Returns the function that stops it.
 */
export function autoRefresh(store: Store, ms: number): () => void {
  const timer = setInterval(() => {
    const { snapshot, busy } = store.get();
    if (busy || document.querySelector('dialog[open]')) return;
    if (snapshot?.settings && snapshot.profile && snapshot.has_token) void store.refresh();
  }, ms);
  return () => clearInterval(timer);
}
