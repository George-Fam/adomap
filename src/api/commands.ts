import { invoke } from '@tauri-apps/api/core';
import { toAppError, type Client } from './client';
import type { AppSnapshot } from './generated/AppSnapshot';
import type { Detection } from './generated/Detection';
import type { Profile } from './generated/Profile';
import type { Refreshed } from './generated/Refreshed';
import type { SettingsForm } from './generated/SettingsForm';

/** Tauri rejects with the serialised `AppError`; anything else is wrapped as `unexpected`. */
async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw toAppError(e);
  }
}

/** The desktop host: the Tauri commands of `src-tauri/src/commands/`. */
export const tauriClient: Client = {
  getState: () => call<AppSnapshot>('get_state'),
  refresh: () => call<Refreshed>('refresh'),
  saveSettings: (form: SettingsForm) => call<AppSnapshot>('save_settings', { form }),
  detectProfile: () => call<Detection>('detect_profile'),
  saveProfile: (profile: Profile) => call<AppSnapshot>('save_profile', { profile }),
  listPresets: () => call<Profile[]>('list_presets'),
  clearToken: () => call<AppSnapshot>('clear_token'),
  openItem: (id: number) => call<null>('open_item', { id }),
};
