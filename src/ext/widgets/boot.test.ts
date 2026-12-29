import { describe, expect, it } from 'vitest';
import type { SnapshotParts } from '../bridge';
import { createExtClient } from '../extClient';
import {
  LEGACY_COLLECTION,
  profileDocumentId,
  PROFILES_COLLECTION,
  PROJECTS_COLLECTION,
  SETTINGS_COLLECTION,
  SETTINGS_DOC_ID,
} from '../profileStore';
import { memoryCacheStorage } from '../snapshotCache';
import { fakeBridge, fakeSdk, HOST, profile } from '../testing';
import { loadWidgetData } from './boot';
import { createSharedLock, memoryLockStore } from './lock';

const NOW_MS = 1_800_000_000_000;

function frame(
  shared: { cache: ReturnType<typeof memoryCacheStorage>; store: ReturnType<typeof memoryLockStore> },
  parts?: SnapshotParts,
) {
  const fake = fakeSdk();
  const { bridge, seen } = fakeBridge();
  let now = NOW_MS;
  const client = () =>
    createExtClient({
      sdk: fake.sdk,
      bridge,
      host: HOST,
      themeStorage: null,
      now: () => now,
      pageProtocol: 'https:',
      cache: shared.cache,
      readOnly: true,
      team: 'Team A',
      parts,
    });
  const lock = createSharedLock({ locks: null, store: shared.store, channel: null, pollMs: 1 });
  return {
    ...fake,
    seen,
    load: () => loadWidgetData(client(), lock, () => now),
    later: (ms: number) => (now += ms),
    saveProfile() {
      fake.data.docs.set(`${PROFILES_COLLECTION}/shared`, {
        id: 'shared',
        __etag: 1,
        format: 2,
        profile: { ...profile('Shared'), id: 'shared' },
      });
      fake.data.docs.set(`${SETTINGS_COLLECTION}/${SETTINGS_DOC_ID}`, {
        id: SETTINGS_DOC_ID,
        __etag: 1,
        format: 1,
        default_profile_id: 'shared',
        process_defaults: {},
      });
    },
  };
}

const shared = () => ({ cache: memoryCacheStorage(), store: memoryLockStore() });

describe('widget data', () => {
  it('asks to set adomap up when there is no shared profile, and writes nothing', async () => {
    const f = frame(shared());
    await expect(f.load()).resolves.toEqual({ kind: 'setup' });
    expect(f.data.docs.size).toBe(0);
    expect(f.seen.profiles).toEqual([]);
  });

  it('fetches once for the team, then serves the cache while it is fresh, then fetches again', async () => {
    const s = shared();
    const a = frame(s);
    a.saveProfile();
    const first = await a.load();
    expect(first.kind).toBe('ready');
    expect(a.seen.profiles).toHaveLength(1);
    expect(JSON.parse(a.seen.settings[0] ?? '{}').projects[0].team).toBe('Team A');
    await a.load();
    expect(a.seen.profiles).toHaveLength(1);
    a.later(15 * 60 * 1000 + 1000);
    await a.load();
    expect(a.seen.profiles).toHaveLength(2);
    expect([...a.data.docs.keys()].sort()).toEqual([
      `${PROFILES_COLLECTION}/shared`,
      `${SETTINGS_COLLECTION}/${SETTINGS_DOC_ID}`,
    ]);
    expect([...a.data.docs.values()].every((d) => d.__etag === 1)).toBe(true);
  });

  it('lets one frame fetch while the others wait for its snapshot in the cache', async () => {
    const s = shared();
    const frames = [frame(s), frame(s), frame(s)];
    frames.forEach((f) => f.saveProfile());
    const out = await Promise.all(frames.map((f) => f.load()));
    expect(out.map((d) => d.kind)).toEqual(['ready', 'ready', 'ready']);
    expect(frames.reduce((n, f) => n + f.seen.profiles.length, 0)).toBe(1);
  });

  it('never keeps a partial snapshot, which the hub would read', async () => {
    const s = shared();
    const f = frame(s, 'cards');
    f.saveProfile();
    await f.load();
    await f.load();
    expect(f.seen.parts).toEqual(['cards', 'cards']);
    expect(s.cache.entries.size).toBe(0);
  });

  it('tells the default profile of the collection from a profile of the project itself', async () => {
    const f = frame(shared());
    f.saveProfile();
    expect(await f.load()).toMatchObject({ kind: 'ready', defaultProfile: 'Shared' });
    f.data.docs.set(`${PROJECTS_COLLECTION}/${HOST.projectId}`, {
      id: HOST.projectId,
      __etag: 1,
      format: 1,
      profile_id: 'shared',
    });
    expect(await f.load()).toMatchObject({ kind: 'ready', defaultProfile: null });
  });

  it('uses a legacy profile as it is, without moving it', async () => {
    const f = frame(shared());
    const key = `${LEGACY_COLLECTION}/${profileDocumentId(HOST.projectId)}`;
    f.data.docs.set(key, { id: profileDocumentId(HOST.projectId), __etag: 1, profile: profile('Old') });
    const out = await f.load();
    expect(out.kind === 'ready' && out.profile.name).toBe('Old');
    expect([...f.data.docs.keys()]).toEqual([key]);
  });

  it('refuses every write of the read-only client', async () => {
    const f = fakeSdk();
    const client = createExtClient({
      sdk: f.sdk,
      bridge: fakeBridge().bridge,
      host: HOST,
      themeStorage: null,
      cache: null,
      readOnly: true,
    });
    await client.getState();
    await expect(client.saveProfile(profile('New'), 'process')).rejects.toMatchObject({ code: 'storage' });
    expect(f.data.docs.size).toBe(0);
  });
});
