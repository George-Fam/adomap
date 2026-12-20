import { toAppError, type Client } from '../api/client';
import type { AppError } from '../api/generated/AppError';
import type { AppSnapshot } from '../api/generated/AppSnapshot';
import type { Detection } from '../api/generated/Detection';
import type { HistoryRequest } from '../api/generated/HistoryRequest';
import type { HistoryResult } from '../api/generated/HistoryResult';
import type { Profile } from '../api/generated/Profile';
import type { ProjectInfo } from '../api/generated/ProjectInfo';
import type { ProjectOverlay } from '../api/generated/ProjectOverlay';
import type { Settings } from '../api/generated/Settings';
import type { SettingsForm } from '../api/generated/SettingsForm';
import type { TeamInfo } from '../api/generated/TeamInfo';
import { activeProject, needsLearning, withLearntProject } from '../domain/settings';

export interface AppState {
  snapshot: AppSnapshot | null;
  busy: boolean;
  error: AppError | null;
  /** What the last refresh did on its own, told once (e.g. a profile field filled from the server). */
  notice: string | null;
}

type Listener = (state: AppState) => void;

export interface StoreOptions {
  /**
   * Whether the host learns the active project's GUID and process on a refresh or a detection
   * and saves them (the desktop). The web extension does not: its project is the host's.
   */
  hostLearnsProjects?: boolean;
}

/**
 * Small observable store over a host `Client` (Tauri on the desktop, the extension SDK in the
 * web extension). Actions never throw: failures land in `state.error`.
 */
export function createStore(client: Client, options: StoreOptions = {}) {
  let state: AppState = { snapshot: null, busy: false, error: null, notice: null };
  const listeners = new Set<Listener>();

  function set(patch: Partial<AppState>): void {
    state = { ...state, ...patch };
    for (const l of [...listeners]) l(state);
  }

  /** Runs a command with busy/error bookkeeping. Returns undefined on failure. */
  async function run<T>(fn: () => Promise<T>): Promise<T | undefined> {
    set({ busy: true, error: null });
    try {
      const out = await fn();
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

  /**
   * Whether a refresh or a detection may have learnt the active project's GUID and process on
   * the host, so the page's settings and profile are stale. Only a host that learns
   * (`hostLearnsProjects`, the desktop) does, with or without saved profiles.
   */
  function mayLearn(): boolean {
    return !!options.hostLearnsProjects && needsLearning(state.snapshot?.settings);
  }

  /** Reloads the snapshot after the host learnt something. Quiet: on failure the old one stays. */
  async function reload(): Promise<void> {
    try {
      set({ snapshot: await client.getState() });
    } catch {
      /* the next load shows it */
    }
  }

  /**
   * Fetches the active project. A result that arrives after another project became active
   * (a switch while it ran) is dropped: it belongs to the other project. `codeSignIn`: the user
   * asked to sign in to Entra ID with a code (`Client.refresh`).
   */
  async function refresh(codeSignIn = false): Promise<boolean> {
    const learn = mayLearn();
    const before = activeProject(state.snapshot?.settings);
    const r = await run(() => (codeSignIn ? client.refresh({ codeSignIn: true }) : client.refresh()));
    if (learn) await reload();
    if (!r || !state.snapshot) return false;
    const now = activeProject(state.snapshot.settings);
    // Compared by id. A refresh that learnt the project's GUID changed its id, not its name.
    const same = now?.id === before?.id || (learn && !!now && now.name === before?.name);
    if (!same) return false;
    // A profile the refresh filled and saved replaces the shown one.
    const profile = r.profile ?? state.snapshot.profile;
    set({ snapshot: { ...state.snapshot, data: r.data, fetched_at: r.fetched_at, profile }, notice: r.notice ?? null });
    return true;
  }

  /** The result of `fn`, or its failure as an `AppError`. Quiet: the busy flag and the state's error stay. */
  async function quiet<T>(fn: () => Promise<T>): Promise<T | AppError> {
    try {
      return await fn();
    } catch (e) {
      return toAppError(e);
    }
  }

  /** Saves `settings` (the host answers with the active project's cache), then fetches it if it can. */
  async function saveThenRefresh(settings: Settings): Promise<boolean> {
    const ok = await snapshotAction(() => client.saveSettings({ settings, token: '' }));
    if (!ok) return false;
    const snap = state.snapshot;
    if (snap?.profile && snap.has_token) await refresh();
    return true;
  }

  return {
    get: (): AppState => state,
    subscribe(l: Listener): () => void {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    clearError(): void {
      set({ error: null });
    },
    load: () => snapshotAction(() => client.getState()),
    refresh: (): Promise<boolean> => refresh(),
    /** Entra ID (desktop): a refresh that starts the device code sign-in, the browser sign-in's fallback. */
    codeSignIn: (): Promise<boolean> => refresh(true),
    saveSettings: (form: SettingsForm) => snapshotAction(() => client.saveSettings(form)),
    /**
     * Makes `id` the active project (desktop): the host saves it and answers with that project's
     * cache, shown at once; then, with a profile and a token, a refresh fetches it.
     */
    async switchProject(id: string): Promise<boolean> {
      const settings = state.snapshot?.settings;
      if (!settings || state.busy || settings.active_project === id || !settings.projects.some((p) => p.id === id))
        return false;
      return saveThenRefresh({ ...settings, active_project: id });
    },
    /**
     * Sets the active project's scope: `team` by name, or `''` for the whole project. Saved with
     * the settings (the web extension keeps it in this browser), then refreshed, as a project switch.
     */
    async switchTeam(team: string): Promise<boolean> {
      const settings = state.snapshot?.settings;
      const project = activeProject(settings);
      if (!settings || !project || state.busy || project.team === team) return false;
      // A lane team picked as the primary team leaves the lanes.
      const lane_teams = (project.lane_teams ?? []).filter((t) => t.toLowerCase() !== team.trim().toLowerCase());
      const projects = settings.projects.map((p) => (p === project ? { ...p, team, lane_teams } : p));
      return saveThenRefresh({ ...settings, projects });
    },
    /**
     * Sets the teams fetched with the active project's team, one Roadmap lane each (#153): saved
     * with the settings (the web extension keeps them in this browser), then refreshed. The
     * primary team and repeats are left out.
     */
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
    /**
     * The projects of the collection, or the failure. Quiet (the busy flag and the state's error
     * stay): the Projects dialog shows the failure itself, and it must not outlive the dialog.
     */
    listProjects: (): Promise<ProjectInfo[] | AppError> => quiet(() => client.listProjects()),
    /**
     * History snapshots of the active project (pace charts), or the failure. Quiet: a chart shows
     * its own failure, and the rest of the page stays usable.
     */
    history: (request: HistoryRequest): Promise<HistoryResult | AppError> => quiet(() => client.history(request)),
    /**
     * The teams of a project. Quiet (the busy flag and the state's error stay): several lists
     * load at once and each failure belongs to its own project.
     */
    listTeams: (projectId: string): Promise<TeamInfo[] | AppError> => quiet(() => client.listTeams(projectId)),
    clearToken: () => snapshotAction(() => client.clearToken()),
    /** Whether the host signs in to Entra ID in the system browser (`entraSignIn`). */
    browserSignIn: !!client.entraSignIn,
    /** Entra ID sign-in in the system browser, where the host has it; false elsewhere. */
    entraSignIn: (): Promise<boolean> => {
      const signIn = client.entraSignIn?.bind(client);
      return signIn ? snapshotAction(signIn) : Promise.resolve(false);
    },
    /** Saves a process profile and, when given, the active project's overlay. */
    saveProfile: (profile: Profile, overlay?: ProjectOverlay | null) =>
      snapshotAction(() => client.saveProfile(profile, overlay)),
    /** Detects the process without touching the busy flag or the error (offline, it is an AppError). */
    detectQuiet: (): Promise<Detection | AppError> => quiet(() => client.detectProfile()),
    async detectProfile(): Promise<Detection | undefined> {
      const learn = mayLearn();
      const d = await run(() => client.detectProfile());
      if (learn) await reload();
      return d;
    },
    /**
     * Learns the active project's GUID and process while they are unknown, and saves them (the
     * desktop's settings dialog, after adding a project): with the host's one-project lookup
     * (`Client.learnProject`), or else from its project list. Quiet: if the lookup fails or
     * does not name the project, nothing changes.
     */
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
    /**
     * Deletes a saved profile no project uses. On a refusal or a failure the snapshot is
     * reloaded (the error stays), so the page shows the host's current profiles and settings.
     */
    async deleteProfile(id: string): Promise<boolean> {
      const ok = await snapshotAction(() => client.deleteProfile(id));
      if (!ok) await reload();
      return ok;
    },
    listPresets: (): Promise<Profile[] | undefined> => run(() => client.listPresets()),
    /** The presets, or the failure. Quiet (the busy flag and the state's error stay). */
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
