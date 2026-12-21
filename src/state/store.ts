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
  notice: string | null;
}

type Listener = (state: AppState) => void;

export interface StoreOptions {
  hostLearnsProjects?: boolean;
}

export function createStore(client: Client, options: StoreOptions = {}) {
  let state: AppState = { snapshot: null, busy: false, error: null, notice: null };
  const listeners = new Set<Listener>();

  function set(patch: Partial<AppState>): void {
    state = { ...state, ...patch };
    for (const l of [...listeners]) l(state);
  }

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

  function mayLearn(): boolean {
    return !!options.hostLearnsProjects && needsLearning(state.snapshot?.settings);
  }

  async function reload(): Promise<void> {
    try {
      set({ snapshot: await client.getState() });
    } catch {
      /* the next load shows it */
    }
  }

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
    const profile = r.profile ?? state.snapshot.profile;
    set({ snapshot: { ...state.snapshot, data: r.data, fetched_at: r.fetched_at, profile }, notice: r.notice ?? null });
    return true;
  }

  async function quiet<T>(fn: () => Promise<T>): Promise<T | AppError> {
    try {
      return await fn();
    } catch (e) {
      return toAppError(e);
    }
  }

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
    codeSignIn: (): Promise<boolean> => refresh(true),
    saveSettings: (form: SettingsForm) => snapshotAction(() => client.saveSettings(form)),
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
    // Uses quiet so failures stay inside the Projects dialog and do not outlive it.
    listProjects: (): Promise<ProjectInfo[] | AppError> => quiet(() => client.listProjects()),
    history: (request: HistoryRequest): Promise<HistoryResult | AppError> => quiet(() => client.history(request)),
    listTeams: (projectId: string): Promise<TeamInfo[] | AppError> => quiet(() => client.listTeams(projectId)),
    clearToken: () => snapshotAction(() => client.clearToken()),
    browserSignIn: !!client.entraSignIn,
    entraSignIn: (): Promise<boolean> => {
      const signIn = client.entraSignIn?.bind(client);
      return signIn ? snapshotAction(signIn) : Promise.resolve(false);
    },
    saveProfile: (profile: Profile, overlay?: ProjectOverlay | null) =>
      snapshotAction(() => client.saveProfile(profile, overlay)),
    detectQuiet: (): Promise<Detection | AppError> => quiet(() => client.detectProfile()),
    async detectProfile(): Promise<Detection | undefined> {
      const learn = mayLearn();
      const d = await run(() => client.detectProfile());
      if (learn) await reload();
      return d;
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
