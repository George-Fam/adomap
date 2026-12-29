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
  DocumentArrowDownRegular,
  DismissRegular,
  DocumentBulletListRegular,
  FolderRegular,
  SettingsRegular,
} from '@fluentui/react-icons';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type { AppError } from '../../api/generated/AppError';
import type { AuthKind } from '../../api/generated/AuthKind';
import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { Profile } from '../../api/generated/Profile';
import type { Theme } from '../../api/generated/Theme';
import { redetectFields, redetectText } from '../../domain/profileUpgrade';
import { shownProfile } from '../../domain/projectView';
import { activeProject, defaultProfileUse, readsOtherData, type DefaultProfileUse } from '../../domain/settings';
import type { ViewMode } from '../../domain/workspace';
import {
  canRefreshByItself,
  credentialsHint,
  detectPlatform,
  keyringText,
  signsInWithComputerAccount,
} from '../../domain/signIn';
import { createRedetectMemory, DEFAULT_PROFILE_DISMISSED_KEY } from '../../state/projectPrefs';
import type { AppState, Store } from '../../state/store';
import { processCheck } from '../profile/processCheck';
import { askedScope } from '../profile/processQuestions';
import type { ProfileOptions } from '../profile/profileView';
import { setUpQuestion } from '../profile/setUp';
import { useQuestions } from '../profile/useQuestions';
import { ScopeSwitch, type ScopeHandle } from '../projects/scope';
import { ProjectSwitcher, switcherShown } from '../projects/switcher';
import { Loading } from '../shared/illustration';
import { EmptyState } from '../shared/ui';
import { isDialogOpen } from '../app/dialogs';
import { isOpen } from '../settings/dialog';
import { openProfile, openProjects, openReview, openSettings, openSetUp, SET_UP } from '../app/openDialogs';
import { useAppSlotsOpen } from '../app/outlet';
import { useAppState, useHost } from '../app/hooks';
import type { AppHost as ShellOptions, HostMode } from '../app/host';
import { Fetched } from './fetched';
import { focusBelow, focusIfLost } from './focus';
import { ProcessBar } from './processBar';
import { ShellToaster } from './toaster';
import { Workspace } from '../workspace';
import { loadRememberedView } from '../workspace/parts';

export type { AppHost as ShellOptions } from '../app/host';

function profileOptions(options: ShellOptions, onSaved?: () => void): ProfileOptions {
  return { onSaved, savedInfo: options.profileMeta };
}

// Mirrors the chosen theme for public/theme.js to read before first paint.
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

function signsInWithEntra(snap: AppSnapshot | null | undefined): boolean {
  return snap?.settings?.connection.auth === 'entra';
}

function needsEntraSignIn(snap: AppSnapshot | null | undefined): boolean {
  return signsInWithEntra(snap) && !snap?.has_token;
}

function hint(e: AppError, mode: HostMode, auth: AuthKind | undefined): string {
  // The token, certificate and credentials hints point to desktop-only settings. The extension's
  // `blocked` errors (origin check, allowlist) say what happened themselves: shown as they are.
  if (mode === 'extension' && e.code !== 'no_profile') return '';
  switch (e.code) {
    case 'no_token':
      // Entra ID: the message itself says how to sign in (the banner offers the browser sign-in).
      return auth === 'entra' ? '' : 'No token stored. Open Settings to add one.';
    case 'no_profile':
      return 'No process profile yet. Open Profile to detect or load one.';
    case 'tls':
      return 'The server certificate is not trusted. Add its CA certificate in Settings.';
    case 'auth':
      return credentialsHint(auth);
    case 'blocked':
      return 'The request was blocked by the read-only allowlist.';
    default:
      return '';
  }
}

function RedetectBanner({ st, options }: { st: AppState; options: ShellOptions }) {
  const { store } = options;
  const redetect = useMemo(() => createRedetectMemory(), []);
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
        if (after?.profile && canRefreshByItself(after)) void store.refresh();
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
              focusBelow();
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

function DefaultProfileBanner({
  use,
  st,
  options,
  onClose,
}: {
  use: DefaultProfileUse;
  st: AppState;
  options: ShellOptions;
  onClose: () => void;
}) {
  const { store } = options;
  const afterSave = (): void => {
    const after = store.get().snapshot;
    if (after?.profile && canRefreshByItself(after)) void store.refresh();
  };
  return (
    <MessageBar intent="info">
      <MessageBarBody>
        {`This project uses the default profile of the collection, "${use.name}". If it does not fit, detect a profile.`}
      </MessageBarBody>
      <MessageBarActions
        containerAction={
          <Button appearance="transparent" aria-label="Dismiss" icon={<DismissRegular />} onClick={onClose} />
        }
      >
        <Button
          disabled={st.busy}
          onClick={() => openProfile(store, { ...profileOptions(options, afterSave), detect: true })}
        >
          Detect a profile
        </Button>
      </MessageBarActions>
    </MessageBar>
  );
}

// One bar about the profile at a time. The questions of the daily check come first. The two others are left for what it
// cannot ask about: a project on the collection default, and a profile that is not compared with a process. A notice of the
// last refresh is about the profile too, and it goes with the next refresh.
function ProfileBanner({ st, options }: { st: AppState; options: ShellOptions }) {
  const { store } = options;
  const closed = useMemo(() => createRedetectMemory(undefined, DEFAULT_PROFILE_DISMISSED_KEY), []);
  const [, setClosed] = useState(0);
  const asked = useQuestions(store);
  if (st.notice) return null;
  if (asked) {
    // The bar is gone when nothing is left to ask, and with it the button that the focus would go back to.
    const review = (): void => openReview(store, () => requestAnimationFrame(focusIfLost));
    return <ProcessBar store={store} asked={asked} busy={st.busy} onReview={review} />;
  }
  if (askedScope(st.snapshot)) return null;
  const use = options.mode === 'extension' ? defaultProfileUse(st.snapshot) : null;
  if (!use || closed.isDismissed(use.projectId, use.profileId)) return <RedetectBanner st={st} options={options} />;
  const close = (): void => {
    focusBelow();
    closed.dismiss(use.projectId, use.profileId);
    setClosed((n) => n + 1);
  };
  return <DefaultProfileBanner use={use} st={st} options={options} onClose={close} />;
}

const SET_UP_CLOSED_KEY = 'adomap.setUpClosed';

// Projects whose question could not be loaded: they are asked again after the page is opened again.
const notShown = new Set<string>();

// True: the question for a new project is open. The data waits for the answer, which can bring another profile.
function askSetUp(options: ShellOptions): boolean {
  const { store } = options;
  const { snapshot: snap, keyring } = store.get();
  const q = setUpQuestion(snap);
  if (!q) return false;
  if (isOpen(SET_UP)) return true;
  // The question comes when that one is closed.
  if (isDialogOpen()) return false;
  const closed = createRedetectMemory(undefined, SET_UP_CLOSED_KEY);
  if (notShown.has(q.projectId) || keyring || needsEntraSignIn(snap) || closed.isDismissed(q.projectId, q.processId))
    return false;
  const read = (): void => {
    const { snapshot: now, busy } = store.get();
    const same = activeProject(now?.settings)?.id === q.projectId;
    const old = !now?.data || options.cacheState?.().stale || (same && now.profile?.id !== q.processProfile.id);
    // Busy: a switch to another project reads its data.
    if (now?.profile && old && !busy && canRefreshByItself(now)) void store.refresh();
  };
  openSetUp(store, {
    question: q,
    onDone: read,
    onNotShown: () => {
      notShown.add(q.projectId);
      read();
    },
    onLater: () => {
      closed.dismiss(q.projectId, q.processId);
      read();
    },
  });
  return true;
}

export function Shell() {
  const options = useHost();
  const { store } = options;
  const desktop = (options.mode ?? 'desktop') === 'desktop';
  const st = useAppState();
  const scope = useRef<ScopeHandle>(null);
  const report = useRef<() => void>(null);
  const [view, setView] = useState<ViewMode | null>(null);

  async function afterSwitch(): Promise<void> {
    const snap = store.get().snapshot;
    if (snap?.profile && canRefreshByItself(snap)) await store.refresh();
  }

  async function doRefresh(): Promise<void> {
    if (store.get().keyring === 'unread') {
      await store.load(true);
      if (store.get().keyring === 'unread') return;
    }
    await store.refreshAsked();
    const e = store.get().error;
    // Entra ID: the banner says how to sign in and offers the browser sign-in; Settings would hide it.
    if (e?.code === 'no_token' && desktop && !signsInWithEntra(store.get().snapshot))
      settingsDialog(options, { required: false });
    else if (e?.code === 'no_profile') openProfile(store, profileOptions(options, afterProfileSave));
  }

  function afterProfileSave(): void {
    const snap = store.get().snapshot;
    if (snap?.profile && canRefreshByItself(snap)) void doRefresh();
  }

  const snap = st.snapshot;
  const name = activeProject(snap?.settings)?.name ?? '';
  // The dialogs need the saved settings; opened before those are loaded, they would show empty forms.
  const loading = desktop && (st.keyring === 'waiting' || (!snap && st.busy));
  const drawable = !!(snap?.data && snap.profile);

  const theme = snap?.settings?.theme;
  useLayoutEffect(() => {
    if (theme) applyTheme(theme);
  }, [theme]);
  const data = snap?.data;
  const profile = snap?.profile;
  const overlay = activeProject(snap?.settings)?.overlay;
  const fetchedAt = snap?.fetched_at ?? null;
  const input = useMemo(
    () => (drawable && data && profile ? { snapshot: data, profile: shownProfile(profile, overlay), fetchedAt } : null),
    [drawable, data, profile, overlay, fetchedAt],
  );
  // Once drawn, the workspace stays mounted (hidden while there is nothing to draw).
  const [shown, setShown] = useState({ input, round: 0, gone: input === null });
  if (input && (shown.gone || input !== shown.input))
    setShown({ input, round: shown.gone ? shown.round + 1 : shown.round, gone: false });
  else if (!input && !shown.gone) setShown({ ...shown, gone: true });

  let empty = '';
  if (!snap) empty = '';
  else if (!snap.settings) empty = 'Not configured yet. Open Settings to connect.';
  else if (!snap.profile) empty = 'No process profile yet. Open Profile to set one up.';
  else if (!snap.data && !st.busy) empty = 'No data yet. Select Refresh.';
  const firstFetch = !!(snap?.settings && snap.profile && !snap.data) && st.busy;

  // While a dialog is open it shows the error itself.
  const dialogOpen = useAppSlotsOpen();
  const error = st.error && !dialogOpen ? st.error : null;
  // Also after another project was chosen or added.
  useEffect(() => {
    if (snap && !st.busy && !dialogOpen) askSetUp(options);
  }, [snap, st.busy, dialogOpen, options]);
  const entra = signsInWithEntra(snap);
  const extra = error ? hint(error, desktop ? 'desktop' : 'extension', snap?.settings?.connection.auth) : '';

  const warnings = [...(snap?.warnings ?? []), ...(snap?.data?.warnings ?? [])];
  const signIn = !!error && error.code === 'no_token' && desktop && entra && !!store.browserSignIn;

  const bars: ReactElement[] = [];
  if (st.keyring === 'waiting')
    bars.push(
      <MessageBar key="keyring" intent="info">
        <MessageBarBody>{keyringText(detectPlatform()).waiting}</MessageBarBody>
      </MessageBar>,
    );
  else if (st.keyring === 'unread')
    bars.push(
      <MessageBar key="keyring" intent="warning">
        <MessageBarBody>{keyringText(detectPlatform()).unread}</MessageBarBody>
        <MessageBarActions>
          <Button disabled={st.busy} onClick={() => void start(options, true)}>
            Try again
          </Button>
        </MessageBarActions>
      </MessageBar>,
    );
  if (error)
    bars.push(
      <MessageBar key="error" intent="error" politeness="assertive">
        <MessageBarBody>{extra ? `${error.message} ${extra}` : error.message}</MessageBarBody>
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
        {/* Azure DevOps already shows a breadcrumb title outside this iframe; keep an sr-only h1 for screen readers. */}
        {desktop ? <h1>adomap</h1> : <h1 className="sr-only">{name ? `adomap – ${name}` : 'adomap'}</h1>}
        {/* The switcher names the active project itself. */}
        <span className="project" hidden={!desktop || switcherShown(st)}>
          {name}
        </span>
        {desktop && <ProjectSwitcher store={store} state={st} />}
        <ScopeSwitch store={store} state={st} ref={scope} lanes={view === 'roadmap' || (!drawable && !st.busy)} />
        <div className="bar-end">
          <Fetched fetchedAt={snap?.fetched_at ?? null} cached={options.cacheState?.().cached ?? false} />
          <Toolbar aria-label="Actions" className="bar-actions">
            <ToolbarButton
              className="bar-refresh"
              icon={st.busy ? <Spinner size="extra-tiny" /> : <ArrowSyncRegular />}
              disabled={!snap?.settings}
              disabledFocusable={st.busy}
              onClick={() => void doRefresh()}
            >
              {st.busy ? 'Working…' : 'Refresh'}
            </ToolbarButton>
            <ToolbarButton icon={<DocumentArrowDownRegular />} disabled={!drawable} onClick={() => report.current?.()}>
              Export report
            </ToolbarButton>
            {desktop && (
              <ToolbarButton
                icon={<FolderRegular />}
                disabled={loading}
                onClick={() => {
                  if (store.get().snapshot?.settings)
                    openProjects(store, {
                      onActiveChanged: () => void afterSwitch(),
                      onSaved: () => scope.current?.forgetTeams?.(),
                    });
                  else settingsDialog(options, { required: false });
                }}
              >
                Projects
              </ToolbarButton>
            )}
            <ToolbarButton
              icon={<DocumentBulletListRegular />}
              disabled={loading}
              onClick={() => openProfile(store, profileOptions(options, afterProfileSave))}
            >
              Profile
            </ToolbarButton>
            <ToolbarButton
              icon={<SettingsRegular />}
              disabled={loading}
              onClick={() => settingsDialog(options, { required: false, connection: desktop })}
            >
              Settings
            </ToolbarButton>
          </Toolbar>
        </div>
      </header>
      <div className="bar-progress">{st.busy && <ProgressBar thickness="medium" aria-label="Working" />}</div>
      <div className="banners">
        <MessageBarGroup>{bars}</MessageBarGroup>
        <ProfileBanner st={st} options={options} />
      </div>
      {(!snap || firstFetch) && <Loading busy={st.busy} />}
      <EmptyState className="empty" text={empty} hidden={empty === ''} />
      <section id="map-root" aria-label="Work item map" hidden={!drawable}>
        {shown.input && (
          <Workspace
            store={store}
            settings={snap?.settings ?? null}
            input={shown.input}
            dataRound={shown.round}
            report={report}
            onView={setView}
            onProfile={() => openProfile(store, profileOptions(options, afterProfileSave))}
          />
        )}
      </section>
      <ShellToaster />
    </>
  );
}

export async function start(options: ShellOptions, ask = false): Promise<void> {
  const { store } = options;
  // From now on it runs after a refresh, at most once a day.
  processCheck(store);
  const desktop = (options.mode ?? 'desktop') === 'desktop';
  await store.load(ask);
  const { snapshot: snap, keyring } = store.get();
  if (!snap) return;
  if (!snap.settings) {
    if (desktop) settingsDialog(options, { required: true });
    return;
  }
  // With an unread sign-in, no request is started and no sign-in dialog opens, because the
  // sign-in may exist.
  if (keyring === 'unread') {
    loadRememberedView(activeProject(snap.settings)?.id);
    return;
  }
  if (desktop && needsEntraSignIn(snap)) {
    settingsDialog(options, { required: false });
    return;
  }
  loadRememberedView(activeProject(snap.settings)?.id);
  if (!snap.profile)
    openProfile(
      store,
      profileOptions(options, () => void store.refresh()),
    );
  else if (!askSetUp(options) && (!snap.data || options.cacheState?.().stale) && canRefreshByItself(snap))
    await store.refresh();
}

export function settingsDialog(options: ShellOptions, how: { required: boolean; connection?: boolean }): void {
  const { store } = options;
  const before = store.get().snapshot?.settings;
  openSettings(store, {
    ...how,
    onSaved: (newSignIn) => {
      if (newSignIn || readsOtherData(before, store.get().snapshot?.settings)) void afterSettings(options);
    },
  });
}

async function afterSettings(options: ShellOptions): Promise<void> {
  const { store } = options;
  const snap = store.get().snapshot;
  if (snap && !snap.profile && canRefreshByItself(snap))
    openProfile(
      store,
      profileOptions(options, () => void store.refresh()),
    );
  else if (snap?.profile && canRefreshByItself(snap)) await store.refresh();
}

export function autoRefresh(store: Store, ms: number): () => void {
  const timer = setInterval(() => {
    const { snapshot, busy, error } = store.get();
    if (busy || isDialogOpen()) return;
    // A refused sign-in can count as a wrong password in the domain, and repeats could lock the account.
    if (error?.code === 'auth' && signsInWithComputerAccount(snapshot)) return;
    if (snapshot?.settings && snapshot.profile && canRefreshByItself(snapshot)) void store.refresh();
  }, ms);
  return () => clearInterval(timer);
}
