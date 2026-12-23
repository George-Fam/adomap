import { describe, expect, it } from 'vitest';
import type { ReadMark } from '../api/generated/ReadMark';
import { createExtClient } from './extClient';
import { createMarkStore, MARKS_MAX, type MarkEntry, type MarkStorage } from './markStorage';
import { fakeBridge, fakeSdk, HOST, memoryStorage } from './testing';

function memoryMarks(): MarkStorage & { entries: Map<string, MarkEntry> } {
  const entries = new Map<string, MarkEntry>();
  return {
    entries,
    get: async (key) => structuredClone(entries.get(key)),
    put: async (entry) => void entries.set(entry.key, structuredClone(entry)),
    remove: async (keys) => void keys.forEach((k) => entries.delete(k)),
    keysOldestFirst: async () => [...entries.values()].sort((a, b) => a.saved_at - b.saved_at).map((e) => e.key),
  };
}

const mark = (read_at = '2026-12-21T09:10:00.000Z'): ReadMark => ({
  format: 1,
  read_at,
  as_of: read_at,
  rules: 'r',
  forecast: { outcome: { kind: 'done' }, measure: 'm' },
  items: [],
  sprints: [],
});
const OWNER = { serverUrl: 'https://tfs.example.com/tfs', collection: 'C', userId: 'one' };

describe('saved copy of the last reading', () => {
  it('is empty on the first visit, then holds one copy per project and team', async () => {
    const store = createMarkStore(
      memoryMarks(),
      () => OWNER,
      () => 1,
    );
    expect(await store.load('p', '')).toEqual({ canKeep: true, mark: null });
    expect(await store.save('p', '', mark(), 1)).toBe(true);
    expect(await store.load('p', ' ')).toEqual({ canKeep: true, mark: mark() });
    expect(await store.load('p', 'A')).toEqual({ canKeep: true, mark: null });
    expect(await store.load('q', '')).toEqual({ canKeep: true, mark: null });
  });

  it('is never shown to another account, and nothing is saved without a user id', async () => {
    const storage = memoryMarks();
    let owner = OWNER;
    const store = createMarkStore(
      storage,
      () => owner,
      () => 1,
    );
    await store.save('p', '', mark(), 1);
    owner = { ...OWNER, userId: 'two' };
    expect(await store.load('p', '')).toEqual({ canKeep: true, mark: null });
    owner = { ...OWNER, userId: '' };
    expect(await store.load('p', '')).toEqual({ canKeep: false });
    expect(await store.save('p', '', mark(), 1)).toBe(false);
    expect(storage.entries.size).toBe(1);
    expect([...storage.entries.keys()].join()).not.toContain('one');
  });

  it('drops what it cannot read and the oldest copies, and never throws', async () => {
    const storage = memoryMarks();
    let now = 0;
    const store = createMarkStore(
      storage,
      () => OWNER,
      () => ++now,
    );
    for (let i = 0; i <= MARKS_MAX; i++) await store.save(`p${i}`, '', mark(), 1);
    expect(storage.entries.size).toBe(MARKS_MAX);
    expect(await store.load('p0', '')).toEqual({ canKeep: true, mark: null });
    for (const e of storage.entries.values()) (e.mark as { format: number }).format = 9;
    expect(await store.load('p1', '')).toEqual({ canKeep: true, mark: null });
    expect(storage.entries.size).toBe(MARKS_MAX - 1);
    const fail = async (): Promise<never> => {
      throw new Error('blocked');
    };
    const broken = createMarkStore(
      { get: fail, put: fail, remove: fail, keysOldestFirst: fail },
      () => OWNER,
      () => 1,
    );
    expect(await broken.load('p', '')).toEqual({ canKeep: false });
    expect(await broken.save('p', '', mark(), 1)).toBe(false);
  });

  it('drops a copy with one broken entry', async () => {
    const good = {
      id: 1,
      item_type: 'Story',
      state: 'New',
      state_category: 'proposed' as const,
      points: null,
      iteration: 'P',
      blocked: false,
    };
    const sprint = { path: 'P\\S1', name: 'S1', start: null, finish: null };
    const read = async (over: object): Promise<unknown> => {
      const storage = memoryMarks();
      const store = createMarkStore(
        storage,
        () => OWNER,
        () => 1,
      );
      await store.save('p', '', { ...mark(), items: [good], sprints: [sprint], ...over } as ReadMark, 1);
      const loaded = await store.load('p', '');
      const kept = loaded.canKeep && loaded.mark !== null;
      expect(storage.entries.size).toBe(kept ? 1 : 0);
      return kept;
    };
    expect(await read({})).toBe(true);
    const bad = [null, { id: 'x' }, { ...good, points: '3' }, { ...good, state_category: 'other' }];
    for (const it of bad) expect(await read({ items: [good, it] })).toBe(false);
    for (const outcome of [null, { kind: 'date' }, { kind: 'x' }])
      expect(await read({ forecast: { outcome, measure: 'm' } })).toBe(false);
    for (const s of [null, {}, { ...sprint, start: 5 }]) expect(await read({ sprints: [s] })).toBe(false);
  });

  it('is offered by the hub and not by a widget', () => {
    const deps = { sdk: fakeSdk().sdk, bridge: fakeBridge().bridge, host: HOST, themeStorage: memoryStorage() };
    const marks = memoryMarks();
    expect(createExtClient({ ...deps, marks }).marks).toBeDefined();
    expect(createExtClient({ ...deps, marks, readOnly: true }).marks).toBeUndefined();
  });
});
