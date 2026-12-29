import { withTeamUnit } from '../domain/pace/teamUnit';
import type { BurndownUnit } from '../domain/pace/unit';
import { toAppError, type Client, type RefreshOptions } from '../api/client';
import type { AppError } from '../api/generated/AppError';
import type { AppSnapshot } from '../api/generated/AppSnapshot';
import type { Detection } from '../api/generated/Detection';
import type { HistoryRequest } from '../api/generated/HistoryRequest';
import type { HistoryResult } from '../api/generated/HistoryResult';
import type { Profile } from '../api/generated/Profile';
import type { ProjectInfo } from '../api/generated/ProjectInfo';
import type { ProjectOverlay } from '../api/generated/ProjectOverlay';
import type { Settings } from '../api/generated/Settings';
import type { SaveScope } from '../api/generated/SaveScope';
import type { SettingsForm } from '../api/generated/SettingsForm';
import type { TeamInfo } from '../api/generated/TeamInfo';
import { activeProject, isProvisional, needsLearning, withLearntProject } from '../domain/settings';
import { canRefreshByItself } from '../domain/signIn';

export interface AppState {
  snapshot: AppSnapshot | null;
  busy: boolean;
  error: AppError | null;
  notice: string | null;
  signIns: number;
  // waiting = the system has not answered yet; unread = the last read failed and adomap
  // does not ask again by itself.
  keyring: 'waiting' | 'unread' | null;
}

type Listener = (state: AppState) => void;

export interface StoreOptions {
  hostLearnsProjects?: boolean;
}

export function createStore(client: Client, options: StoreOptions = {}) {
  let state: AppState = { snapshot: null, busy: false, error: null, notice: null, signIns: 0, keyring: null };
  let signedOut = false;
  let signInChanges = 0;
  const listeners = new Set<Listener>();
  const refreshed = new Set<() => void>();

  function set(patch: Partial<AppState>): void {
    const [before, now] = [state.snapshot, patch.snapshot].map((s) => activeProject(s?.settings));
    // A message is about the project that was open. A learnt id is no other project.
    const other = !!before && !!now && before.id !== now.id && before.name !== now.name;
    state = { ...state, ...(other && { notice: null }), ...patch };
    for (const l of [...listeners]) l(state);
  }

  function awaitingSignIn(): boolean {
    const snap = state.snapshot;
    return snap?.settings?.connection.auth === 'entra' && (signedOut || !snap.has_token);
  }

  // Any request can complete a pending Entra device-code sign-in, after which the host clears
  // the previous account's data, so sync the page with host state.
  async function call<T>(fn: () => Promise<T>): Promise<T> {
    const waiting = awaitingSignIn();
    try {
      return await fn();
    } catch (e) {
      if (toAppError(e).code === 'no_token') signedOut = true;
      throw e;
    } finally {
      const snap = waiting ? await client.getState().catch(() => null) : null;
      if (snap?.has_token && awaitingSignIn()) {
        signedOut = false;
        set({ snapshot: snap, signIns: state.signIns + 1 });
      }
    }
  }

  async function run<T>(fn: () => Promise<T>): Promise<T | undefined> {
    set({ busy: true, error: null });
    try {
      const out = await call(fn);
      set({ busy: false });
      return out;
    } catch (e) {
      set({ busy: false, error: toAppError(e) });
      return undefined;
    }
  }

  async function snapshotAction(fn: () => Promise<AppSnapshot>): Promise<boolean> {
    const snap = await run(fn);
    if (!snap) return false;
    set({ snapshot: snap });
    return true;
  }

  // A failed sign-in change may already have cleared data or stored the token, so resync with host state.
  async function signInAction(fn: () => Promise<AppSnapshot>): Promise<boolean> {
    const snap = await run(fn);
    signedOut = false;
    signInChanges++;
    set({ signIns: state.signIns + 1, ...(snap ? { snapshot: snap, keyring: null } : {}) });
    if (!snap) await reload();
    return !!snap;
  }

  async function load(ask = false): Promise<boolean> {
    let answered = false;
    let unread = false;
    const read = async (): Promise<AppSnapshot> => {
      try {
        const snap = await client.getState({
          ask,
          onKeyring(now) {
            if (now === 'unread') unread = true;
            // The notice travels apart from the answer and can arrive after it.
            else if (!answered) set({ keyring: 'waiting' });
          },
        });
        // Signing in with the Windows account or a Kerberos ticket uses no saved token, so a
        // failed read does not matter.
        unread &&= snap.settings?.connection.auth !== 'windows';
        return snap;
      } finally {
        answered = true;
        const keyring = unread ? 'unread' : null;
        if (state.keyring !== keyring) set({ keyring });
      }
    };
    return snapshotAction(read);
  }

  function mayLearn(): boolean {
    return !!options.hostLearnsProjects && needsLearning(state.snapshot?.settings);
  }

  async function reload(): Promise<void> {
    const { signIns } = state;
    try {
      const snapshot = await client.getState();
      if (signIns === state.signIns) set({ snapshot });
    } catch {
      /* the next load shows it */
    }
  }

  const processOf = (s: AppSnapshot) => activeProject(s.settings)?.process_template_id;

  // adomap-cli can change the sign-in while the app runs, clearing the host data the page still shows.
  // A refresh can also find that the project moved, and then fail to load its items.
  async function recheck(): Promise<void> {
    const before = state.snapshot;
    if (!before) return;
    // This runs each time the window gets focus. On macOS, answering the keychain dialog
    // with Allow (once) gives the focus back, so a keyring read here would open the next
    // dialog without end. Look without the keyring first, and read it only when the data is gone.
    const now = await client.getState({ peek: true }).catch(() => null);
    const moved = !!now && processOf(now) !== processOf(before);
    if (!now || (!moved && (now.data || !before.data))) return;
    const snap = await client.getState().catch(() => null);
    if (!snap || state.snapshot !== before) return;
    if (moved) set({ snapshot: snap });
    else if (!snap.data) set({ snapshot: snap, signIns: state.signIns + 1 });
  }

  async function refresh(how?: RefreshOptions): Promise<boolean> {
    const learn = mayLearn();
    const before = activeProject(state.snapshot?.settings);
    const changesBefore = signInChanges;
    const r = await run(() => (how ? client.refresh(how) : client.refresh()));
    if (state.error?.code === 'keyring') set({ error: null, keyring: 'unread' });
    const changed = changesBefore !== signInChanges;
    if (learn || changed || r?.moved) await reload();
    else if (!r && options.hostLearnsProjects) await recheck();
    if (changed || !r || !state.snapshot) return false;
    const now = activeProject(state.snapshot.settings);
    // Compared by id. A refresh that learnt the project's GUID changed its id, not its name.
    const same = now?.id === before?.id || (learn && !!now && now.name === before?.name);
    if (!same) return false;
    const profile = r.profile ?? state.snapshot.profile;
    set({ snapshot: { ...state.snapshot, data: r.data, fetched_at: r.fetched_at, profile }, notice: r.notice ?? null });
    for (const l of [...refreshed]) l();
    return true;
  }

  async function quiet<T>(fn: () => Promise<T>): Promise<T | AppError> {
    try {
      return await call(fn);
    } catch (e) {
      return toAppError(e);
    }
  }

  async function saveThenRefresh(settings: Settings): Promise<boolean> {
    const ok = await snapshotAction(() => client.saveSettings({ settings, token: '' }));
    if (!ok) return false;
    const snap = state.snapshot;
    if (snap?.profile && canRefreshByItself(snap)) await refresh();
    return true;
  }

  return {
    marks: client.marks,
    get: (): AppState => state,
    subscribe(l: Listener): () => void {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    // After a refresh that loaded the data. Nothing waits for the listener.
    onRefreshed(l: () => void): void {
      refreshed.add(l);
    },
    clearError(): void {
      set({ error: null });
    },
    recheck,
    notify(notice: string): void {
      set({ notice });
    },
    load,
    refresh: (): Promise<boolean> => refresh(),
    refreshAsked: (): Promise<boolean> => refresh({ asked: true }),
    codeSignIn: (): Promise<boolean> => refresh({ codeSignIn: true, asked: true }),
    saveSettings: (form: SettingsForm) => {
      const auth = state.snapshot?.settings?.connection.auth;
      const signIn = form.token.trim() !== '' || (auth !== undefined && auth !== form.settings.connection.auth);
      return (signIn ? signInAction : snapshotAction)(() => client.saveSettings(form));
    },
    async checkSettings(form: SettingsForm): Promise<boolean> {
      const check = client.checkSettings?.bind(client);
      return !check || (await run(() => check(form))) !== undefined;
    },
    async switchProject(id: string): Promise<boolean> {
      const settings = state.snapshot?.settings;
      if (!settings || state.busy || settings.active_project === id || !settings.projects.some((p) => p.id === id))
        return false;
      return saveThenRefresh({ ...settings, active_project: id });
    },
    async switchTeam(team: string): Promise<boolean> {
      const settings = state.snapshot?.settings;
      const project = activeProject(settings);
      if (!settings || !project || state.busy || project.team === team) return false;
      // A lane team picked as the primary team leaves the lanes.
      const lane_teams = (project.lane_teams ?? []).filter((t) => t.toLowerCase() !== team.trim().toLowerCase());
      const projects = settings.projects.map((p) => (p === project ? { ...p, team, lane_teams } : p));
      return saveThenRefresh({ ...settings, projects });
    },
    async switchLanes(lanes: string[]): Promise<boolean> {
      const settings = state.snapshot?.settings;
      const project = activeProject(settings);
      if (!settings || !project || state.busy) return false;
      const primary = project.team.trim().toLowerCase();
      const next = lanes
        .map((t) => t.trim())
        .filter(
          (t, i, all) =>
            t !== '' && t.toLowerCase() !== primary && all.findIndex((x) => x.toLowerCase() === t.toLowerCase()) === i,
        );
      if (JSON.stringify(next) === JSON.stringify(project.lane_teams ?? [])) return true;
      const projects = settings.projects.map((p) => (p === project ? { ...p, lane_teams: next } : p));
      return saveThenRefresh({ ...settings, projects });
    },
    async saveTeamUnit(team: string, unit: BurndownUnit | null): Promise<boolean> {
      const settings = state.snapshot?.settings;
      const project = activeProject(settings);
      if (!settings || !project || state.busy) return false;
      const team_units = withTeamUnit(project.team_units ?? {}, team, unit);
      const projects = settings.projects.map((p) => (p === project ? { ...p, team_units } : p));
      return snapshotAction(() => client.saveSettings({ settings: { ...settings, projects }, token: '' }));
    },
    // Uses quiet so failures stay inside the Projects dialog and do not outlive it.
    listProjects: (): Promise<ProjectInfo[] | AppError> => quiet(() => client.listProjects()),
    history: (request: HistoryRequest): Promise<HistoryResult | AppError> => quiet(() => client.history(request)),
    listTeams: (projectId: string): Promise<TeamInfo[] | AppError> => quiet(() => client.listTeams(projectId)),
    clearToken: () => signInAction(() => client.clearToken()),
    browserSignIn: !!client.entraSignIn,
    entraSignIn: (): Promise<boolean> => {
      const signIn = client.entraSignIn?.bind(client);
      return signIn ? signInAction(signIn) : Promise.resolve(false);
    },
    // Reload when it is refused, because somebody else can have saved another version.
    async saveProfile(profile: Profile, scope: SaveScope, overlay?: ProjectOverlay | null): Promise<boolean> {
      // Another window can have opened another project. A provisional id can be out of date in the host.
      const project = activeProject(state.snapshot?.settings);
      const id = project && !isProvisional(project.id) ? project.id : null;
      const ok = await snapshotAction(() =>
        client.saveProfile(profile, scope, overlay, id, project?.process_template_id),
      );
      if (!ok) await reload();
      return ok;
    },
    detectQuiet: (): Promise<Detection | AppError> => quiet(() => client.detectProfile()),
    // Beside other actions: nothing waits for it.
    checkProcess: (): Promise<Detection | AppError> => quiet(() => client.checkProcess()),
    async detectProfile(): Promise<Detection | undefined> {
      const learn = mayLearn();
      const d = await run(() => client.detectProfile());
      if (learn) await reload();
      return d;
    },
    // Only the area path and the filters of the project: no profile is written. `shown`: types that the team hides and
    // the project shows from now on.
    async saveOverlay(overlay: ProjectOverlay, shown: readonly string[] = []): Promise<boolean> {
      const settings = state.snapshot?.settings;
      const project = activeProject(settings);
      if (!settings || !project || state.busy) return false;
      const shown_types = [...new Set([...(project.shown_types ?? []), ...shown])];
      const next = { ...project, overlay, ...(shown_types.length > 0 && { shown_types }) };
      const projects = settings.projects.map((p) => (p === project ? next : p));
      const ok = await snapshotAction(() => client.saveSettings({ settings: { ...settings, projects }, token: '' }));
      // Refused: someone else can have changed them.
      if (!ok) await reload();
      return ok;
    },
    // Quiet, and beside other actions: only the name of the process goes into the snapshot, except after a move.
    async learnProcessName(): Promise<void> {
      const before = state.snapshot;
      const id = activeProject(before?.settings)?.id;
      if (!id || before?.process_name || !client.learnProject || needsLearning(before?.settings)) return;
      const learnt = await client.learnProject().catch(() => null);
      const now = state.snapshot;
      if (!learnt || now?.settings?.active_project !== id || learnt.settings?.active_project !== id) return;
      // It moved to another process, which can have another profile.
      if (processOf(learnt) !== processOf(now)) set({ snapshot: learnt });
      else if (learnt.process_name) set({ snapshot: { ...now, process_name: learnt.process_name } });
    },
    async learnProject(): Promise<void> {
      const settings = state.snapshot?.settings;
      if (!settings || !needsLearning(settings)) return;
      let next;
      // Busy while the lookup runs, so the dialog's actions wait; quiet on failure.
      set({ busy: true });
      try {
        if (client.learnProject) {
          set({ snapshot: await client.learnProject() });
          return;
        }
        next = withLearntProject(settings, await client.listProjects());
      } catch {
        return;
      } finally {
        set({ busy: false });
      }
      if (next) {
        const learnt = next;
        await snapshotAction(() => client.saveSettings({ settings: learnt, token: '' }));
      }
    },
    // Reload on refusal or failure so the page reflects the host's current profiles and settings.
    async deleteProfile(id: string): Promise<boolean> {
      const ok = await snapshotAction(() => client.deleteProfile(id));
      if (!ok) await reload();
      return ok;
    },
    listPresets: (): Promise<Profile[] | undefined> => run(() => client.listPresets()),
    presets: (): Promise<Profile[] | AppError> => quiet(() => client.listPresets()),
    async openItem(id: number): Promise<void> {
      await run(() => client.openItem(id));
    },
    async revealTrace(): Promise<void> {
      await run(() => client.revealTrace());
    },
  };
}

export type Store = ReturnType<typeof createStore>;
