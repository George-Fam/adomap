import {
  Button,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  MessageBarGroup,
  ProgressBar,
  Spinner,
  Toolbar,
  ToolbarButton,
} from '@fluentui/react-components';
import {
  ArrowSyncRegular,
  DismissRegular,
  DocumentBulletListRegular,
  FolderRegular,
  SettingsRegular,
} from '@fluentui/react-icons';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type { AppError } from '../../api/generated/AppError';
import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { Profile } from '../../api/generated/Profile';
import type { Theme } from '../../api/generated/Theme';
import { redetectFields, redetectText } from '../../domain/profileUpgrade';
import { activeProject } from '../../domain/settings';
import { createRedetectMemory } from '../../state/projectPrefs';
import type { AppState, Store } from '../../state/store';
import { openProfile, type ProfileOptions } from '../profile/profileView';
import { openProjects } from '../projects/projectsDialog';
import { scopeSwitch } from '../projects/scope';
import { projectSwitcher, type Picker } from '../projects/switcher';
import { openSettings } from '../settings/settingsDialog';
import { EmptyState } from '../shared/ui';
import { isDialogOpen } from '../app/dialogs';
import { useAppState, useHost } from '../app/hooks';
import type { AppHost as ShellOptions, HostMode } from '../app/host';
import { Fetched } from './fetched';
import { mountWorkspace, type Workspace } from '../workspace';

export type { AppHost as ShellOptions } from '../app/host';

/** Profile dialog options from the shell options, plus `onSaved`. */
function profileOptions(options: ShellOptions, onSaved?: () => void): ProfileOptions {
  return { onSaved, savedInfo: options.profileMeta };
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
  }, [wanted, store]);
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
    <MessageBar intent="info" className="redetect">
      <MessageBarBody>{redetectText(fields)}</MessageBarBody>
      <MessageBarActions
        containerAction={
          <Button
            appearance="transparent"
            aria-label="Dismiss"
            icon={<DismissRegular />}
            onClick={() => {
              redetect.dismiss(projectId, profile.id);
              setDismissed((n) => n + 1);
            }}
          />
        }
      >
        <Button disabled={st.busy} onClick={detect}>
          Detect process
        </Button>
      </MessageBarActions>
    </MessageBar>
  );
}

/** Transition only: an imperative toolbar picker, made once, shown the store's state on every change. */
function LegacyPicker({ make, state }: { make: () => Picker; state: AppState }) {
  const ref = useRef<HTMLSpanElement>(null);
  const picker = useRef<Picker | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const made = make();
    picker.current = made;
    el.replaceChildren(made.el);
    return () => {
      picker.current = null;
      el.replaceChildren();
    };
    // Made once.
  }, []);
  useEffect(() => picker.current?.update(state), [state]);
  return <span ref={ref} className="legacy-island" />;
}

/** The data the workspace draws. */
interface WorkspaceInput {
  snapshot: NonNullable<AppSnapshot['data']>;
  profile: Profile;
  fetchedAt: number | null;
}

/** Transition only: the imperative workspace, mounted once, given each new input. */
function LegacyWorkspace({ store, input }: { store: Store; input: WorkspaceInput }) {
  const ref = useRef<HTMLDivElement>(null);
  const workspace = useRef<Workspace | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    workspace.current ??= mountWorkspace(el, store);
    workspace.current.update(input.snapshot, input.profile, input.fetchedAt);
  }, [store, input]);
  return <div ref={ref} className="legacy-island" />;
}

/** The page under the providers: the header, the banners and the workspace. */
export function Shell() {
  const options = useHost();
  const { store } = options;
  const desktop = (options.mode ?? 'desktop') === 'desktop';
  const st = useAppState();
  const scope = useRef<{ forgetTeams(): void } | null>(null);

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

  const theme = snap?.settings?.theme;
  useLayoutEffect(() => {
    if (theme) applyTheme(theme);
  }, [theme]);
  // A new object when the data or the profile changes, and when they come back after a gap: the
  // workspace takes them in again then.
  const data = snap?.data;
  const profile = snap?.profile;
  const fetchedAt = snap?.fetched_at ?? null;
  const input = useMemo(
    () => (drawable && data && profile ? { snapshot: data, profile, fetchedAt } : null),
    [drawable, data, profile, fetchedAt],
  );
  // Once drawn, the workspace stays mounted (hidden while there is nothing to draw).
  const [shown, setShown] = useState(input);
  if (input && input !== shown) setShown(input);

  let empty = '';
  if (!snap) empty = '';
  else if (!snap.settings) empty = 'Not configured yet.';
  else if (!snap.profile) empty = 'No process profile yet. Open Profile to set one up.';
  else if (!snap.data) empty = 'No data yet. Press Refresh.';

  // While a dialog is open it shows the error itself.
  const dialogOpen = isDialogOpen();
  const error = st.error && !dialogOpen ? st.error : null;
  const entra = signsInWithEntra(snap);
  const extra = error ? hint(error, desktop ? 'desktop' : 'extension', entra) : '';

  const warnings = [...(snap?.warnings ?? []), ...(snap?.data?.warnings ?? [])];
  const signIn = !!error && error.code === 'no_token' && desktop && entra && !!store.browserSignIn;

  const bars: ReactElement[] = [];
  if (error)
    bars.push(
      <MessageBar key="error" intent="error" politeness="assertive">
        <MessageBarBody>{extra ? `${error.message} ${extra}` : error.message}</MessageBarBody>
        {/* Entra ID with no sign-in (desktop): sign in in the browser from here, then the profile or the data. */}
        {signIn && (
          <MessageBarActions>
            <Button
              appearance="primary"
              disabled={st.busy}
              onClick={() => void store.entraSignIn().then((ok) => (ok ? afterSettings(options) : undefined))}
            >
              Sign in with Microsoft
            </Button>
          </MessageBarActions>
        )}
      </MessageBar>,
    );
  warnings.forEach((w, i) =>
    bars.push(
      <MessageBar key={`w${i}`} intent="warning">
        <MessageBarBody>{w}</MessageBarBody>
      </MessageBar>,
    ),
  );
  if (st.notice)
    bars.push(
      <MessageBar key="notice" intent="info">
        <MessageBarBody>{st.notice}</MessageBarBody>
      </MessageBar>,
    );

  return (
    <>
      <header className="bar">
        {/* The extension sits under Azure DevOps's breadcrumb, which names the project: no visible title (#138).
            The breadcrumb is in Azure DevOps's page, not in this frame, so the frame keeps a heading for screen readers. */}
        {desktop ? <h1>adomap</h1> : <h1 className="sr-only">{name ? `adomap – ${name}` : 'adomap'}</h1>}
        {/* The switcher names the active project itself. */}
        <span className="project" hidden={!desktop || (snap?.settings?.projects ?? []).length >= 2}>
          {name}
        </span>
        {/* Desktop: several projects are tracked, one is shown. The web extension stays on its own. */}
        {desktop && <LegacyPicker make={() => projectSwitcher(store)} state={st} />}
        {/* The active project's scope, the whole project or one team (the extension keeps it per user). */}
        <LegacyPicker
          make={() => {
            const made = scopeSwitch(store);
            scope.current = made;
            return made;
          }}
          state={st}
        />
        <Fetched fetchedAt={snap?.fetched_at ?? null} cached={options.cacheState?.().cached ?? false} />
        <Toolbar aria-label="Actions" className="bar-actions">
          <ToolbarButton
            appearance="primary"
            icon={st.busy ? <Spinner size="extra-tiny" /> : <ArrowSyncRegular />}
            disabled={!snap?.settings}
            disabledFocusable={st.busy}
            onClick={() => void doRefresh()}
          >
            {st.busy ? 'Working…' : 'Refresh'}
          </ToolbarButton>
          {desktop && (
            <ToolbarButton
              icon={<FolderRegular />}
              onClick={() => {
                if (store.get().snapshot?.settings)
                  openProjects(store, {
                    onActiveChanged: () => void afterSwitch(),
                    onSaved: () => scope.current?.forgetTeams?.(),
                  });
                else openSettings(store, { required: false });
              }}
            >
              Projects
            </ToolbarButton>
          )}
          <ToolbarButton
            icon={<DocumentBulletListRegular />}
            onClick={() => openProfile(store, profileOptions(options, afterProfileSave))}
          >
            Profile
          </ToolbarButton>
          <ToolbarButton
            icon={<SettingsRegular />}
            onClick={() => openSettings(store, { required: false, connection: desktop })}
          >
            Settings
          </ToolbarButton>
        </Toolbar>
      </header>
      <div className="bar-progress">{st.busy && <ProgressBar thickness="medium" aria-label="Working" />}</div>
      <div className="banners">
        <MessageBarGroup>{bars}</MessageBarGroup>
        <RedetectBanner st={st} options={options} />
      </div>
      {!snap && <Spinner className="empty" size="small" label="Loading…" />}
      <EmptyState className="empty" text={empty} hidden={empty === ''} />
      <section id="map-root" aria-label="Work item map" hidden={!drawable}>
        {shown && <LegacyWorkspace store={store} input={shown} />}
      </section>
    </>
  );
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
    if (busy || isDialogOpen()) return;
    if (snapshot?.settings && snapshot.profile && snapshot.has_token) void store.refresh();
  }, ms);
  return () => clearInterval(timer);
}
