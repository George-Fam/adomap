import type { AppSnapshot } from '../api/generated/AppSnapshot';
import type { AuthKind } from '../api/generated/AuthKind';

// The desktop app can sign in without a token on Windows (SSPI) and Linux (GSSAPI) only; every other system answers
// NotImplemented in the Rust adapter (crates/adomap-app/src/infra/auth/negotiate.rs).
export type Platform = 'windows' | 'linux' | 'other';

interface NavigatorLike {
  platform?: string;
  userAgent?: string;
  userAgentData?: { platform?: string };
}

export function detectPlatform(nav: NavigatorLike | undefined = globalThis.navigator): Platform {
  const raw = `${nav?.userAgentData?.platform ?? ''} ${nav?.platform ?? ''} ${nav?.userAgent ?? ''}`.toLowerCase();
  // Android and ChromeOS user agents say Linux but never run the desktop app.
  if (/android|cros/.test(raw)) return 'other';
  if (/win/.test(raw) && !/darwin/.test(raw)) return 'windows';
  if (/mac|iphone|ipad/.test(raw)) return 'other';
  if (/linux|x11/.test(raw)) return 'linux';
  return 'other';
}

export function signsInWithComputerAccount(snap: AppSnapshot | null | undefined, platform = detectPlatform()): boolean {
  return snap?.settings?.connection.auth === 'windows' && platform !== 'other';
}

// has_token is about a stored token only, and the computer account needs none.
export function canRefreshByItself(snap: AppSnapshot | null | undefined, platform = detectPlatform()): boolean {
  return !!snap?.has_token || signsInWithComputerAccount(snap, platform);
}

const LABELS: Record<AuthKind, string> = {
  pat: 'Personal access token',
  windows: 'Windows account',
  entra: 'Microsoft Entra ID',
};

const WINDOWS_LABEL: Record<Platform, string> = {
  windows: 'Windows account',
  linux: 'Kerberos ticket (experimental)',
  other: 'Not available on this system',
};

export function authLabel(kind: AuthKind, platform: Platform): string {
  return kind === 'windows' ? WINDOWS_LABEL[platform] : LABELS[kind];
}

/** Choices for the Authentication dropdown. A saved `windows` stays listed where it cannot work, so it is visible and can be changed. */
export function authKinds(platform: Platform, services: boolean, current: AuthKind): AuthKind[] {
  const kinds: AuthKind[] = ['pat'];
  if (platform !== 'other' || current === 'windows') kinds.push('windows');
  if (services) kinds.push('entra');
  return kinds;
}

export function authDisabled(kind: AuthKind, platform: Platform, services: boolean): boolean {
  return kind === 'windows' && (services || platform === 'other');
}

const HINTS = {
  services: 'Azure DevOps Services supports a personal access token or Microsoft Entra ID.',
  windows: 'Uses your signed-in Windows account. Azure DevOps Server over HTTPS only.',
  linux: 'Uses your Kerberos ticket from kinit. Experimental. Azure DevOps Server over HTTPS only.',
  other: 'This sign-in option is not available on this system. Choose another option.',
};

export function authHint(platform: Platform, services: boolean, auth: AuthKind): string | undefined {
  if (auth === 'windows' && platform === 'other') return HINTS.other;
  if (services) return HINTS.services;
  if (auth !== 'windows') return undefined;
  return platform === 'windows' ? HINTS.windows : HINTS.linux;
}

export function credentialsHint(auth: AuthKind | undefined): string {
  return auth === 'pat' ? 'The server rejected the credentials. Check the token in Settings.' : '';
}

export interface KeyringText {
  waiting: string;
  unread: string;
}

// Each system gets its own words so nobody reads about a store they do not have. The 'other' row is macOS,
// the only other system the desktop app is built for.
const KEYRING: Record<Platform, KeyringText> = {
  windows: {
    waiting: 'adomap is waiting for the sign-in saved in Credential Manager and goes on by itself when it arrives.',
    unread: 'adomap could not read the sign-in saved in Credential Manager. Select Try again.',
  },
  linux: {
    waiting:
      'adomap is waiting for the sign-in saved in the keyring and goes on when it arrives. If the keyring is locked, a dialog may ask for its password.',
    unread:
      'adomap could not read the sign-in saved in the keyring. Select Try again, and enter the password again if prompted.',
  },
  other: {
    waiting:
      'adomap is waiting for the sign-in saved in the keychain and goes on when it arrives. If a dialog appears, choose Always Allow to end the question for later starts too, or Allow to end it until adomap quits.',
    unread:
      'adomap could not read the sign-in saved in the keychain. Select Try again, then choose Always Allow to end the question for later starts too, or Allow to end it until adomap quits.',
  },
};

export function keyringText(platform: Platform): KeyringText {
  return KEYRING[platform];
}
