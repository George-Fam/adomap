import { toAppError, type Client } from '../api/client';
import type { AppError } from '../api/generated/AppError';
import type { AppSnapshot } from '../api/generated/AppSnapshot';
import type { Detection } from '../api/generated/Detection';
import type { Profile } from '../api/generated/Profile';
import type { ProjectOverlay } from '../api/generated/ProjectOverlay';
import type { SettingsForm } from '../api/generated/SettingsForm';

export interface AppState {
  snapshot: AppSnapshot | null;
  busy: boolean;
  error: AppError | null;
}

type Listener = (state: AppState) => void;

/**
 * Small observable store over a host `Client` (Tauri on the desktop, the extension SDK in the
 * web extension). Actions never throw: failures land in `state.error`.
 */
export function createStore(client: Client) {
  let state: AppState = { snapshot: null, busy: false, error: null };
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
    async refresh(): Promise<boolean> {
      const r = await run(() => client.refresh());
      if (!r || !state.snapshot) return false;
      set({ snapshot: { ...state.snapshot, data: r.data, fetched_at: r.fetched_at } });
      return true;
    },
    saveSettings: (form: SettingsForm) => snapshotAction(() => client.saveSettings(form)),
    clearToken: () => snapshotAction(() => client.clearToken()),
    /** Saves a process profile and, when given, the active project's overlay. */
    saveProfile: (profile: Profile, overlay?: ProjectOverlay | null) =>
      snapshotAction(() => client.saveProfile(profile, overlay)),
    detectProfile: (): Promise<Detection | undefined> => run(() => client.detectProfile()),
    listPresets: (): Promise<Profile[] | undefined> => run(() => client.listPresets()),
    async openItem(id: number): Promise<void> {
      await run(() => client.openItem(id));
    },
    async revealTrace(): Promise<void> {
      await run(() => client.revealTrace());
    },
  };
}

export type Store = ReturnType<typeof createStore>;
