import { invoke } from '@tauri-apps/api/core';
import type { AppError } from './generated/AppError';
import type { AppSnapshot } from './generated/AppSnapshot';
import type { Detection } from './generated/Detection';
import type { Profile } from './generated/Profile';
import type { Refreshed } from './generated/Refreshed';
import type { SettingsForm } from './generated/SettingsForm';

/** Tauri rejects with the serialised `AppError`; anything else is wrapped as `unexpected`. */
export function toAppError(e: unknown): AppError {
  if (typeof e === 'object' && e !== null && 'code' in e && 'message' in e) return e as AppError;
  return { code: 'unexpected', message: String(e) };
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw toAppError(e);
  }
}

export const getState = () => call<AppSnapshot>('get_state');
export const refresh = () => call<Refreshed>('refresh');
export const saveSettings = (form: SettingsForm) => call<AppSnapshot>('save_settings', { form });
export const detectProfile = () => call<Detection>('detect_profile');
export const saveProfile = (profile: Profile) => call<AppSnapshot>('save_profile', { profile });
export const listPresets = () => call<Profile[]>('list_presets');
export const clearToken = () => call<AppSnapshot>('clear_token');
export const openItem = (id: number) => call<null>('open_item', { id });
