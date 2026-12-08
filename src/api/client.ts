import type { AppError } from './generated/AppError';
import type { AppSnapshot } from './generated/AppSnapshot';
import type { Detection } from './generated/Detection';
import type { Profile } from './generated/Profile';
import type { Refreshed } from './generated/Refreshed';
import type { SettingsForm } from './generated/SettingsForm';

/**
 * What the page needs from its host, whatever the host is: the desktop app (`commands.ts`,
 * Tauri) or the web extension. Pure: no host import here, so the store and the views can be
 * bundled without one.
 *
 * Every method rejects with an `AppError` (or with anything `toAppError` can wrap).
 */
export interface Client {
  getState(): Promise<AppSnapshot>;
  refresh(): Promise<Refreshed>;
  saveSettings(form: SettingsForm): Promise<AppSnapshot>;
  detectProfile(): Promise<Detection>;
  saveProfile(profile: Profile): Promise<AppSnapshot>;
  listPresets(): Promise<Profile[]>;
  clearToken(): Promise<AppSnapshot>;
  openItem(id: number): Promise<null>;
}

/** A structured `AppError` is kept; anything else is wrapped as `unexpected`. */
export function toAppError(e: unknown): AppError {
  if (typeof e === 'object' && e !== null && 'code' in e && 'message' in e) return e as AppError;
  return { code: 'unexpected', message: String(e) };
}
