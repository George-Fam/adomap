import { render } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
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
import { ScopeSwitch, type ScopeHandle } from '../projects/scope';
import { ProjectSwitcher, switcherShown } from '../projects/switcher';
import { openSettings } from '../settings/settingsDialog';
import { Banner } from '../shared/preact';
import { Fetched } from './fetched';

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

/**
 * The re-detect prompt for a profile from an older version (`redetectFields`), unless dismissed
 * for this profile in this project. Its button opens the profile with a detection to review;
 * the profile changes only when the user saves it.
 */
function RedetectBanner({ st, options }: { st: AppState; options: ShellOptions }) {
  const { store } = options;
  const redetect = useMemo(() => createRedetectMemory(), []);
  /** The presets: asked once, when there is a profile. Null until then or on failure. */
  const [presets, setPresets] = useState<Profile[] | null>(null);
  const asked = useRef(false);
  const [, setDismissed] = useState(0);
  const profile = st.snapshot?.profile;
  const projectId = activeProject(st.snapshot?.settings)?.id;
  const wanted = !!profile && !!projectId;
  useEffect(() => {
    if (!wanted || asked.current) return;
    asked.current = true;
    void store.presets().then((p) => {
      if (Array.isArray(p)) setPresets(p);
    });
  }, [wanted]);
  if (!profile || !projectId || !presets || redetect.isDismissed(projectId, profile.id)) return null;
  const fields = redetectFields(profile, presets);
  if (fields.length === 0) return null;
  const detect = (): void =>
    openProfile(store, {
      ...profileOptions(options, () => {
        // Saved after a detection from the prompt: a field still unset is one the server lacks
        // (or the user left out), so the prompt is not shown again for this profile.
        const after = store.get().snapshot;
        const pid = activeProject(after?.settings)?.id;
        if (after?.profile && pid && redetectFields(after.profile, presets).length > 0) {
          redetect.dismiss(pid, after.profile.id);
          setDismissed((n) => n + 1);
        }
        if (after?.profile && after.has_token) void store.refresh();
      }),
      detect: true,
    });
  return (
    <Banner kind="info" class="redetect">
      {redetectText(fields)}{' '}
      <button type="button" disabled={st.busy} onClick={detect}>
        Detect process
      </button>
      <button
        type="button"
        class="banner-close"
        aria-label="Dismiss"
        title="Dismiss"
        onClick={() => {
          redetect.dismiss(projectId, profile.id);
          setDismissed((n) => n + 1);
        }}
      >
        ×
      </button>
    </Banner>
  );
}

function Shell({ options }: { options: ShellOptions }) {
  const { store } = options;
  const desktop = (options.mode ?? 'desktop') === 'desktop';
  const [st, setSt] = useState(() => store.get());
  // Subscribed at mount (a layout effect runs in the first render): no change is missed.
  useLayoutEffect(() => {
    setSt(store.get());
    return store.subscribe(setSt);
  }, []);
  const scope = useRef<ScopeHandle>({}).current;
  const last = useRef<{ data?: unknown; profile?: unknown; theme?: Theme }>({}).current;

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

  const snap = st.snapshot;
  const name = activeProject(snap?.settings)?.name ?? '';
  // Without data or a profile (new project, new profile) the old workspace must not stay
  // on screen. Forgetting what was drawn makes the next data render again.
  const drawable = !!(snap?.data && snap.profile);

  useLayoutEffect(() => {
    if (snap?.settings && snap.settings.theme !== last.theme) {
      last.theme = snap.settings.theme;
      applyTheme(last.theme);
    }
    if (!drawable) {
      last.data = undefined;
      last.profile = undefined;
    } else if (snap?.data && snap.profile && (snap.data !== last.data || snap.profile !== last.profile)) {
      last.data = snap.data;
      last.profile = snap.profile;
      for (const cb of mapListeners) cb(snap, snap.profile);
    }
  });

  let empty = '';
  if (!snap) empty = 'Loading…';
  else if (!snap.settings) empty = 'Not configured yet.';
  else if (!snap.profile) empty = 'No process profile yet. Open Profile to set one up.';
  else if (!snap.data) empty = 'No data yet. Press Refresh.';

  // While a dialog is open it shows the error itself.
  const error = st.error && !document.querySelector('dialog[open]') ? st.error : null;
  const entra = signsInWithEntra(snap);
  const extra = error ? hint(error, desktop ? 'desktop' : 'extension', entra) : '';

  return (
    <>
      <header class="bar">
        {/* The extension sits under Azure DevOps's breadcrumb, which names the project: no visible title (#138).
            The breadcrumb is in Azure DevOps's page, not in this frame, so the frame keeps a heading for screen readers. */}
        {desktop ? <h1>adomap</h1> : <h1 class="sr-only">{name ? `adomap – ${name}` : 'adomap'}</h1>}
        {/* The switcher names the active project itself. */}
        <span class="project" hidden={!desktop || switcherShown(st)}>
          {name}
        </span>
        {/* Desktop: several projects are tracked, one is shown. The web extension stays on its own. */}
        {desktop && <ProjectSwitcher store={store} state={st} />}
        {/* The active project's scope, the whole project or one team (the extension keeps it per user). */}
        <ScopeSwitch store={store} state={st} handle={scope} />
        <Fetched fetchedAt={snap?.fetched_at ?? null} cached={options.cacheState?.().cached ?? false} />
        <div class="bar-actions">
          <button type="button" class="primary" disabled={st.busy || !snap?.settings} onClick={() => void doRefresh()}>
            {st.busy ? 'Working…' : 'Refresh'}
          </button>
          {desktop && (
            <button
              type="button"
              onClick={() => {
                if (store.get().snapshot?.settings)
                  openProjects(store, {
                    onActiveChanged: () => void afterSwitch(),
                    onSaved: () => scope.forgetTeams?.(),
                  });
                else openSettings(store, { required: false });
              }}
            >
              Projects
            </button>
          )}
          <button type="button" onClick={() => openProfile(store, profileOptions(options, afterProfileSave))}>
            Profile
          </button>
          <button type="button" onClick={() => openSettings(store, { required: false, connection: desktop })}>
            Settings
          </button>
        </div>
      </header>
      <div class="banners">
        {error && (
          <Banner kind="error">
            {extra ? `${error.message} ${extra}` : error.message}
            {/* Entra ID with no sign-in (desktop): sign in in the browser from here, then the profile or the data. */}
            {error.code === 'no_token' && desktop && entra && store.browserSignIn && (
              <>
                {' '}
                <button
                  type="button"
                  class="primary"
                  disabled={st.busy}
                  onClick={() => void store.entraSignIn().then((ok) => (ok ? afterSettings(options) : undefined))}
                >
                  Sign in with Microsoft
                </button>
              </>
            )}
          </Banner>
        )}
        {[...(snap?.warnings ?? []), ...(snap?.data?.warnings ?? [])].map((w, i) => (
          <Banner key={`w${i}`} kind="warning">
            {w}
          </Banner>
        ))}
        {st.notice && <Banner kind="info">{st.notice}</Banner>}
        <RedetectBanner st={st} options={options} />
      </div>
      <p class="empty muted" hidden={empty === ''}>
        {empty}
      </p>
      <section id="map-root" aria-label="Work item map" hidden={!drawable} />
    </>
  );
}

export function mountShell(root: HTMLElement, options: ShellOptions): void {
  render(<Shell options={options} />, root);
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
