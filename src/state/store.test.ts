import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSnapshot } from '../api/generated/AppSnapshot';

vi.mock('../api/commands', async (orig) => {
  const actual = await orig<typeof import('../api/commands')>();
  return {
    ...actual,
    getState: vi.fn(),
    refresh: vi.fn(),
    saveSettings: vi.fn(),
    clearToken: vi.fn(),
    detectProfile: vi.fn(),
    saveProfile: vi.fn(),
    listPresets: vi.fn(),
    openItem: vi.fn(),
  };
});

import * as api from '../api/commands';
import { createStore } from './store';

const snap = (over: Partial<AppSnapshot> = {}): AppSnapshot => ({
  settings: null,
  has_token: false,
  profile: null,
  data: null,
  fetched_at: null,
  ...over,
});

describe('store', () => {
  beforeEach(() => vi.resetAllMocks());

  it('load stores the snapshot and toggles busy', async () => {
    vi.mocked(api.getState).mockResolvedValue(snap({ has_token: true }));
    const s = createStore();
    const seen: boolean[] = [];
    s.subscribe((st) => seen.push(st.busy));
    expect(await s.load()).toBe(true);
    expect(s.get().snapshot?.has_token).toBe(true);
    expect(seen).toEqual([true, false, false]);
  });

  it('keeps the AppError on failure and clears it on the next call', async () => {
    vi.mocked(api.getState).mockRejectedValueOnce({ code: 'no_token', message: 'no token' });
    vi.mocked(api.getState).mockResolvedValueOnce(snap());
    const s = createStore();
    expect(await s.load()).toBe(false);
    expect(s.get().error).toEqual({ code: 'no_token', message: 'no token' });
    expect(s.get().busy).toBe(false);
    expect(await s.load()).toBe(true);
    expect(s.get().error).toBeNull();
  });

  it('refresh merges data and fetched_at into the snapshot', async () => {
    vi.mocked(api.getState).mockResolvedValue(snap());
    const data = { items: [], dependencies: [], iterations: [], warnings: ['w'] };
    vi.mocked(api.refresh).mockResolvedValue({ data, fetched_at: 42 });
    const s = createStore();
    await s.load();
    expect(await s.refresh()).toBe(true);
    expect(s.get().snapshot?.fetched_at).toBe(42);
    expect(s.get().snapshot?.data?.warnings).toEqual(['w']);
  });

  it('wraps non-structured rejections as unexpected', async () => {
    vi.mocked(api.detectProfile).mockRejectedValue(new Error('boom'));
    const s = createStore();
    expect(await s.detectProfile()).toBeUndefined();
    expect(s.get().error?.code).toBe('unexpected');
  });

  it('saveSettings replaces the snapshot', async () => {
    vi.mocked(api.saveSettings).mockResolvedValue(snap({ has_token: true }));
    const s = createStore();
    const form = {
      server_url: 'https://x',
      collection: 'c',
      project: 'p',
      auth: 'pat',
      api_version: '7.0',
      allow_http: false,
      ca_cert_path: '',
      theme: 'system',
      token: 't',
    } as const;
    expect(await s.saveSettings(form)).toBe(true);
    expect(api.saveSettings).toHaveBeenCalledWith(form);
    expect(s.get().snapshot?.has_token).toBe(true);
  });

  it('setOptions notifies subscribers', () => {
    const s = createStore();
    const fn = vi.fn();
    s.subscribe(fn);
    s.setOptions({ groupLevel: 1 });
    expect(s.get().options).toEqual({ groupLevel: 1 });
    expect(fn).toHaveBeenCalledOnce();
  });
});
