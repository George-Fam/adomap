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
