import { describe, expect, it, vi } from 'vitest';
import type { HistoryRequest } from '../api/generated/HistoryRequest';
import type { HistorySnapshot } from '../api/generated/HistorySnapshot';
import { createStore } from '../state/store';
import { isSnapshot } from './bridge';
import { createExtClient } from './extClient';
import {
  CACHE_FRESH_SECS,
  CACHE_MAX_KEYS,
  createHistoryCache,
  createSnapshotCache,
  HISTORY_MAX_ENTRIES,
  memoryCacheStorage,
} from './snapshotCache';
import { fakeBridge, fakeSdk, HOST, memoryStorage, profile, SNAPSHOT, TOKEN, USER_ID } from './testing';

const T0 = 1_800_000_000_000;
const OTHER_USER = '00000000-0000-4000-8000-0000000000bb';

function load(
  sdk: ReturnType<typeof fakeSdk>,
  cache: ReturnType<typeof memoryCacheStorage>,
  nowMs: number,
  userId = USER_ID,
) {
  const { bridge, seen } = fakeBridge();
  const client = createExtClient({
    sdk: sdk.sdk,
    bridge,
    host: { ...HOST, userId },
    themeStorage: memoryStorage(),
    now: () => nowMs,
    pageProtocol: 'https:',
    cache,
  });
  return { client, seen, store: createStore(client) };
}

describe('extension snapshot cache', () => {
  it('shows the cached snapshot at once on a new page load, and asks to refresh it when stale', async () => {
    const sdk = fakeSdk();
    const cache = memoryCacheStorage();
    const first = load(sdk, cache, T0);
    await first.client.saveProfile(profile('Mine'), 'process');
    await first.client.refresh();
    expect(cache.entries.size).toBe(1);

    const later = T0 + (CACHE_FRESH_SECS + 60) * 1000;
    const second = load(sdk, cache, later);
    const snap = await second.client.getState();
    expect(snap.data).toEqual(SNAPSHOT);
    expect(snap.fetched_at).toBe(T0 / 1000);
    expect(second.client.cacheState()).toEqual({ cached: true, stale: true });
    expect(second.seen.profiles).toEqual([]);

    await second.store.load();
    expect(await second.store.refresh()).toBe(true);
    expect(second.client.cacheState()).toEqual({ cached: false, stale: false });
    expect(second.store.get().snapshot?.fetched_at).toBe(later / 1000);
  });

  it('does not ask to refresh a fresh cache', async () => {
    const sdk = fakeSdk();
    const cache = memoryCacheStorage();
    const first = load(sdk, cache, T0);
    await first.client.saveProfile(profile('Mine'), 'process');
    await first.client.refresh();

    const second = load(sdk, cache, T0 + (CACHE_FRESH_SECS - 1) * 1000);
    expect((await second.client.getState()).data).toEqual(SNAPSHOT);
    expect(second.client.cacheState()).toEqual({ cached: true, stale: false });
  });

  it('drops the entry when the profile changes, and misses for another profile', async () => {
    const sdk = fakeSdk();
    const cache = memoryCacheStorage();
    const first = load(sdk, cache, T0);
    const saved = await first.client.saveProfile(profile('Mine'), 'process');
    await first.client.refresh();
    expect(cache.entries.size).toBe(1);

    await first.client.saveProfile({ ...saved.profile!, name: 'Mine, renamed' }, 'process');
    expect(cache.entries.size).toBe(0);
    await first.client.refresh();
    expect(cache.entries.size).toBe(1);

    const [entry] = [...cache.entries.values()];
    cache.entries.set(`${entry!.scope}|other`, { ...entry!, key: `${entry!.scope}|other` });
    cache.entries.delete(entry!.key);
    expect((await load(sdk, cache, T0).client.getState()).data).toBeNull();
  });

  it('never shows one account the snapshot of another, and stores no user id', async () => {
    const sdk = fakeSdk();
    const cache = memoryCacheStorage();
    const first = load(sdk, cache, T0);
    await first.client.saveProfile(profile('Mine'), 'process');
    await first.client.refresh();
    expect((await load(sdk, cache, T0, OTHER_USER).client.getState()).data).toBeNull();
    expect((await load(sdk, cache, T0).client.getState()).data).toEqual(SNAPSHOT);
    expect(JSON.stringify([...cache.entries.values()])).not.toContain(USER_ID);
  });

  it('without a user id reads and keeps the entries of earlier versions; with one, never reads them and removes them', async () => {
    const sdk = fakeSdk();
    const cache = memoryCacheStorage();
    const old = load(sdk, cache, T0, '');
    await old.client.saveProfile(profile('Mine'), 'process');
    await old.client.refresh();
    const [key] = [...cache.entries.keys()];
    expect(key).toMatch(/^\["https:/);
    const past = { instant: 'x', past: true, items: [], predecessors: [], dependencies: [] };
    cache.history.set('0a', { key: '0a', scope: '0a', snapshot: past, used_at: 1 });
    expect((await load(sdk, cache, T0, '').client.getState()).data).toEqual(SNAPSHOT);
    expect(cache.history.size).toBe(1);

    const own = load(sdk, cache, T0);
    expect((await own.client.getState()).data).toBeNull();
    await own.client.refresh();
    await vi.waitFor(() => expect(cache.history.size).toBe(0));
    expect(cache.entries.has(key!)).toBe(false);
    expect(cache.entries.size).toBe(1);
  });

  it('keeps the last keys only, evicting the least recently used', async () => {
    const storage = memoryCacheStorage();
    let t = 1;
    const cache = createSnapshotCache(storage, () => t++, isSnapshot);
    const entry = (n: number) => ({ key: `k${n}`, scope: `s${n}`, snapshot: SNAPSHOT, fetched_at: n });
    for (let n = 0; n < CACHE_MAX_KEYS; n++) await cache.write(entry(n));
    expect((await cache.read('k0'))?.fetched_at).toBe(0);
    await cache.write(entry(99));
    expect([...storage.entries.keys()].sort()).toEqual(['k0', 'k2', 'k3', 'k4', 'k99']);
  });

  it('keeps no token or credential in the stored entries', async () => {
    const sdk = fakeSdk();
    const cache = memoryCacheStorage();
    const first = load(sdk, cache, T0);
    await first.client.saveProfile(profile('Mine'), 'process');
    await first.client.refresh();
    expect(first.seen.tokens.length).toBeGreaterThan(0);
    const stored = [...cache.entries.values()];
    const text = JSON.stringify(stored);
    expect(text).not.toContain(TOKEN);
    expect(text.toLowerCase()).not.toContain('authorization');
    expect(Object.keys(stored[0]!).sort()).toEqual(['fetched_at', 'key', 'scope', 'snapshot', 'used_at']);
  });

  it('falls back to a plain fetch, with one warning, when an entry is corrupt or the storage fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sdk = fakeSdk();
    const cache = memoryCacheStorage();
    const first = load(sdk, cache, T0);
    await first.client.saveProfile(profile('Mine'), 'process');
    await first.client.refresh();
    const [entry] = [...cache.entries.values()];
    cache.entries.set(entry!.key, { ...entry!, snapshot: { nope: 1 } as never });

    expect((await load(sdk, cache, T0).client.getState()).data).toBeNull();
    expect(cache.entries.size).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);

    const broken = { ...memoryCacheStorage(), get: () => Promise.reject(new Error('quota')) };
    const client = createExtClient({
      sdk: sdk.sdk,
      bridge: fakeBridge().bridge,
      host: HOST,
      themeStorage: null,
      cache: broken,
    });
    expect((await client.getState()).data).toBeNull();
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe('extension past history cache', () => {
  function historyLoad(
    sdk: ReturnType<typeof fakeSdk>,
    cache: ReturnType<typeof memoryCacheStorage>,
    userId = USER_ID,
  ) {
    const asked: string[][] = [];
    const { bridge } = fakeBridge();
    const client = createExtClient({
      sdk: sdk.sdk,
      bridge: {
        ...bridge,
        async fetch_history(_s: string, _p: string, request_json: string) {
          const { instants } = JSON.parse(request_json) as HistoryRequest;
          asked.push(instants);
          const snapshots = instants.map((instant) => ({
            instant,
            past: instant < '2030',
            items: [],
            predecessors: [],
            dependencies: [],
          }));
          return JSON.stringify({ snapshots, future: [], warnings: [] });
        },
      },
      host: { ...HOST, userId },
      themeStorage: memoryStorage(),
      now: () => T0,
      pageProtocol: 'https:',
      cache,
    });
    return { client, asked };
  }

  it('lets another frame find the past instants, but fetches "now" again; another account, scope or iteration misses', async () => {
    const sdk = fakeSdk();
    const cache = memoryCacheStorage();
    const request: HistoryRequest = {
      instants: ['2026-04-14T00:00:00Z', '2031-01-01T00:00:00Z'],
      iteration: 'Atlas\\Sprint 8',
    };
    const a = historyLoad(sdk, cache);
    await a.client.saveProfile(profile('Mine'), 'process');
    await a.client.history(request);
    expect(a.asked).toEqual([request.instants]);
    expect(cache.history.size).toBe(1);
    expect(JSON.stringify([...cache.history.values()])).not.toContain(TOKEN);

    const b = historyLoad(sdk, cache);
    await b.client.getState();
    const answer = await b.client.history(request);
    expect(b.asked).toEqual([['2031-01-01T00:00:00Z']]);
    expect(answer.snapshots.map((snap) => snap.instant)).toEqual(request.instants);

    const other = historyLoad(sdk, cache, OTHER_USER);
    await other.client.getState();
    await other.client.history(request);
    expect(other.asked).toEqual([request.instants]);

    await b.client.history({ ...request, iteration: null });
    expect(b.asked[1]).toEqual(request.instants);

    const c = historyLoad(sdk, cache);
    await c.client.getState();
    await c.client.saveProfile({ ...profile('Mine'), blocked_states: ['Stuck'] }, 'process');
    await c.client.history(request);
    expect(c.asked[0]).toEqual(request.instants);
  });

  it('keeps the last entries used, drops a corrupt one, and survives a failing storage', async () => {
    const storage = memoryCacheStorage();
    let clock = 1;
    const history = createHistoryCache(storage, () => clock++);
    const snap = (i: number): HistorySnapshot => ({
      instant: `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}Z`,
      past: true,
      items: [],
      predecessors: [],
      dependencies: [],
    });
    const many = new Map<string, HistorySnapshot>();
    for (let i = 0; i < HISTORY_MAX_ENTRIES + 3; i++) many.set(`k${i}`, snap(i));
    await history.write('s', many);
    expect(storage.history.size).toBe(HISTORY_MAX_ENTRIES);
    expect(storage.history.has('k0')).toBe(false);
    expect(storage.history.has(`k${HISTORY_MAX_ENTRIES + 2}`)).toBe(true);

    expect([...(await history.read(['k3'])).keys()]).toEqual(['k3']);
    await history.write('s', new Map([['new', snap(1)]]));
    expect(storage.history.has('k3')).toBe(true);
    expect(storage.history.has('k4')).toBe(false);

    storage.history.set('k3', { ...storage.history.get('k3')!, snapshot: { nope: 1 } as never });
    expect((await history.read(['k3'])).size).toBe(0);
    expect(storage.history.has('k3')).toBe(false);

    const broken = createHistoryCache(
      {
        ...storage,
        getHistory: () => Promise.reject(new Error('quota')),
        putHistory: () => Promise.reject(new Error('quota')),
      },
      () => 0,
    );
    expect((await broken.read(['k5'])).size).toBe(0);
    await expect(broken.write('s', new Map([['x', snap(2)]]))).resolves.toBeUndefined();
  });
});
