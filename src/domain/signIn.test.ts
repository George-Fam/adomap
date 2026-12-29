import { describe, expect, it } from 'vitest';
import type { AppSnapshot } from '../api/generated/AppSnapshot';
import type { AuthKind } from '../api/generated/AuthKind';
import { DEFAULT_SETTINGS } from './settings';
import {
  authDisabled,
  authHint,
  authKinds,
  authLabel,
  canRefreshByItself,
  credentialsHint,
  detectPlatform,
  keyringText,
  type Platform,
} from './signIn';

const SYSTEMS: Record<Platform, { platform: string; userAgent: string }> = {
  windows: { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/130.0' },
  linux: { platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15' },
  other: { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15' },
};

describe('sign-in choices per system', () => {
  it('detects the system from the browser platform values', () => {
    expect(detectPlatform(SYSTEMS.windows)).toBe('windows');
    expect(detectPlatform(SYSTEMS.linux)).toBe('linux');
    expect(detectPlatform(SYSTEMS.other)).toBe('other');
    expect(detectPlatform({ userAgentData: { platform: 'Windows' } })).toBe('windows');
    expect(detectPlatform({})).toBe('other');
  });

  it('Windows: the Windows account, not experimental', () => {
    expect(authKinds('windows', false, 'pat')).toEqual(['pat', 'windows']);
    expect(authLabel('windows', 'windows')).not.toMatch(/experimental|kerberos/i);
    expect(authLabel('windows', 'windows')).toMatch(/windows/i);
    expect(authDisabled('windows', 'windows', false)).toBe(false);
  });

  it('Linux: a Kerberos ticket, experimental, never called Windows', () => {
    expect(authKinds('linux', false, 'pat')).toEqual(['pat', 'windows']);
    expect(authLabel('windows', 'linux')).toMatch(/kerberos/i);
    expect(authLabel('windows', 'linux')).toMatch(/experimental/i);
    expect(authLabel('windows', 'linux')).not.toMatch(/windows/i);
    expect(authHint('linux', false, 'windows')).not.toMatch(/windows/i);
    expect(authDisabled('windows', 'linux', false)).toBe(false);
  });

  it('macOS and others: no such choice, unless a saved one needs to stay visible', () => {
    expect(authKinds('other', false, 'pat')).toEqual(['pat']);
    expect(authKinds('other', true, 'pat')).toEqual(['pat', 'entra']);
    expect(authKinds('other', false, 'windows')).toEqual(['pat', 'windows']);
    expect(authDisabled('windows', 'other', false)).toBe(true);
    expect(authHint('other', false, 'windows')).toBeTruthy();
  });

  it('points to the token only when the sign-in uses one', () => {
    expect(credentialsHint('pat')).toMatch(/token/i);
    for (const auth of ['windows', 'entra', undefined] as const) expect(credentialsHint(auth)).toBe('');
  });

  it('Services hosts never offer it as a working choice', () => {
    for (const p of ['windows', 'linux', 'other'] as const) expect(authDisabled('windows', p, true)).toBe(true);
  });

  it('the notices about the saved sign-in name only the store of the own system', () => {
    const names: Record<Platform, RegExp> = { windows: /credential manager/i, linux: /keyring/i, other: /keychain/i };
    const all: Platform[] = ['windows', 'linux', 'other'];
    for (const platform of all) {
      for (const text of Object.values(keyringText(platform)) as string[]) {
        for (const p of all) expect(names[p].test(text), text).toBe(p === platform);
        expect(text).not.toMatch(/macos|linux/i);
        expect(/always allow/i.test(text), text).toBe(platform === 'other');
      }
    }
  });
});

describe('refreshing without being asked', () => {
  const snap = (auth: AuthKind, has_token = false): AppSnapshot => ({
    settings: { ...DEFAULT_SETTINGS, connection: { ...DEFAULT_SETTINGS.connection, auth } },
    has_token,
    profile: null,
    profile_source: null,
    profiles: [],
    data: null,
    fetched_at: null,
    warnings: [],
  });

  it('needs a stored token or the computer account', () => {
    expect(canRefreshByItself(snap('pat', true), 'other')).toBe(true);
    expect(canRefreshByItself(snap('windows'), 'windows')).toBe(true);
    expect(canRefreshByItself(snap('windows'), 'linux')).toBe(true);
    for (const auth of ['pat', 'entra'] as const) expect(canRefreshByItself(snap(auth), 'windows'), auth).toBe(false);
    expect(canRefreshByItself(null, 'windows')).toBe(false);
  });

  it('not with the computer account where the system has no such sign-in', () => {
    expect(canRefreshByItself(snap('windows'), 'other')).toBe(false);
  });
});
