import type { HistorySnapshot } from '../api/generated/HistorySnapshot';
import type { Snapshot } from '../api/generated/Snapshot';
import { done, openDb, wrap } from './idb';

export const CACHE_FRESH_SECS = 15 * 60;
export const CACHE_MAX_KEYS = 5;
export const HISTORY_MAX_ENTRIES = 240;

const DB_NAME = 'adomap.ext.cache';
const DB_VERSION = 2;
const ENTRIES = 'entries';
const META = 'meta';
const HISTORY = 'history';

// Never store a token or auth header here.
export interface CacheEntry {
  key: string;
  scope: string;
  snapshot: Snapshot;
  fetched_at: number;
  used_at: number;
}

// Past snapshots are immutable so they have no fetched_at expiry; never store tokens or headers.
export interface HistoryEntry {
  key: string;
  scope: string;
  snapshot: HistorySnapshot;
  used_at: number;
}

export type CacheMeta = Pick<CacheEntry, 'key' | 'scope' | 'used_at'>;

export interface CacheStorage {
  get(key: string): Promise<unknown>;
  put(entry: CacheEntry): Promise<void>;
  remove(keys: string[]): Promise<void>;
  list(): Promise<CacheMeta[]>;
  getHistory(keys: string[]): Promise<unknown[]>;
  putHistory(entries: HistoryEntry[]): Promise<void>;
  removeHistory(keys: string[]): Promise<void>;
  listHistory(): Promise<Pick<HistoryEntry, 'key' | 'used_at'>[]>;
  historyKeys(): Promise<string[]>;
}

// 32-bit FNV-1a hex digest.
export function hashText(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export interface SnapshotCache {
  read(key: string): Promise<CacheEntry | null>;
  write(entry: Omit<CacheEntry, 'used_at'>): Promise<void>;
  dropScope(scope: string): Promise<void>;
}

// Best effort: storage failures never throw, degrading to a miss or no-op with one warning per page load.
export function createSnapshotCache(
  storage: CacheStorage,
  now: () => number,
  isSnapshot: (v: unknown) => v is Snapshot,
): SnapshotCache {
  let warned = false;
  const warn = () => {
    if (warned) return;
    warned = true;
    console.warn('adomap: the snapshot cache is unavailable; the page fetches as usual.');
  };
  async function guard<T>(fallback: T, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch {
      warn();
      return fallback;
    }
  }
  function valid(v: unknown, key: string): v is CacheEntry {
    const e = v as Partial<CacheEntry> | null;
    return (
      !!e &&
      typeof e === 'object' &&
      e.key === key &&
      typeof e.scope === 'string' &&
      typeof e.fetched_at === 'number' &&
      Number.isFinite(e.fetched_at) &&
      isSnapshot(e.snapshot)
    );
  }
  return {
    read: (key) =>
      guard<CacheEntry | null>(null, async () => {
        const raw = await storage.get(key);
        if (raw === undefined || raw === null) return null;
        if (!valid(raw, key)) {
          await storage.remove([key]);
          warn();
          return null;
        }
        const entry = { ...raw, used_at: now() };
        await storage.put(entry);
        return entry;
      }),
    write: (entry) =>
      guard<undefined>(undefined, async () => {
        const metas = await storage.list();
        await storage.put({ ...entry, used_at: now() });
        const rest = metas.filter((m) => m.key !== entry.key);
        const stale = rest.filter((m) => m.scope === entry.scope).map((m) => m.key);
        const others = rest.filter((m) => m.scope !== entry.scope).sort((a, b) => a.used_at - b.used_at);
        const evict = others.slice(0, Math.max(0, others.length + 1 - CACHE_MAX_KEYS)).map((m) => m.key);
        const drop = [...stale, ...evict];
        if (drop.length) await storage.remove(drop);
        return undefined;
      }),
    dropScope: (scope) =>
      guard<undefined>(undefined, async () => {
        const keys = (await storage.list()).filter((m) => m.scope === scope).map((m) => m.key);
        if (keys.length) await storage.remove(keys);
        return undefined;
      }),
  };
}

// Concatenates forward and reversed 32-bit FNV-1a hashes to reduce collisions.
export function hashScope(text: string): string {
  return hashText(text) + hashText([...text].reverse().join(''));
}

const ACCOUNT_MARK = '@';

// Hashes the user id so raw ids are never stored; empty falls back to the unprefixed keys of earlier versions.
export function accountPrefix(userId: string): string {
  return userId ? `${ACCOUNT_MARK}${hashScope(userId)}|` : '';
}

// Earlier keys start with '[' (snapshots) or a hex digit (history), never ACCOUNT_MARK; failures retry on the next load.
export async function dropUnownedEntries(storage: CacheStorage): Promise<void> {
  const unowned = (key: string) => !key.startsWith(ACCOUNT_MARK);
  try {
    const snapshots = (await storage.list()).map((m) => m.key).filter(unowned);
    if (snapshots.length) await storage.remove(snapshots);
    const history = (await storage.historyKeys()).filter(unowned);
    if (history.length) await storage.removeHistory(history);
  } catch {
    return;
  }
}

export interface HistoryCache {
  read(keys: string[]): Promise<Map<string, HistorySnapshot>>;
  write(scope: string, snapshots: Map<string, HistorySnapshot>): Promise<void>;
}

export function createHistoryCache(storage: CacheStorage, now: () => number): HistoryCache {
  const guard = async <T>(fallback: T, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch {
      return fallback;
    }
  };
  return {
    read: (keys) =>
      guard(new Map<string, HistorySnapshot>(), async () => {
        const found = new Map<string, HistorySnapshot>();
        const touched: HistoryEntry[] = [];
        const bad: string[] = [];
        for (const raw of await storage.getHistory(keys)) {
          const e = raw as Partial<HistoryEntry> | null;
          const snap = e?.snapshot as Partial<HistorySnapshot> | undefined;
          if (
            e &&
            typeof e.key === 'string' &&
            keys.includes(e.key) &&
            typeof e.scope === 'string' &&
            snap &&
            snap.past === true &&
            typeof snap.instant === 'string' &&
            Array.isArray(snap.items) &&
            Array.isArray(snap.predecessors) &&
            Array.isArray(snap.dependencies)
          ) {
            found.set(e.key, e.snapshot as HistorySnapshot);
            touched.push({ key: e.key, scope: e.scope, snapshot: e.snapshot as HistorySnapshot, used_at: now() });
          } else if (e && typeof e.key === 'string') bad.push(e.key);
        }
        if (bad.length) await storage.removeHistory(bad);
        if (touched.length) await storage.putHistory(touched);
        return found;
      }),
    write: (scope, snapshots) =>
      guard<undefined>(undefined, async () => {
        if (snapshots.size === 0) return undefined;
        const at = now();
        await storage.putHistory([...snapshots].map(([key, snapshot]) => ({ key, scope, snapshot, used_at: at })));
        const all = (await storage.listHistory()).sort((a, b) => a.used_at - b.used_at);
        const evict = all.slice(0, Math.max(0, all.length - HISTORY_MAX_ENTRIES)).map((m) => m.key);
        if (evict.length) await storage.removeHistory(evict);
        return undefined;
      }),
  };
}

export function memoryCacheStorage(): CacheStorage & {
  entries: Map<string, CacheEntry>;
  history: Map<string, HistoryEntry>;
} {
  const entries = new Map<string, CacheEntry>();
  const history = new Map<string, HistoryEntry>();
  return {
    entries,
    history,
    getHistory: async (keys) => keys.flatMap((k) => (history.has(k) ? [structuredClone(history.get(k))] : [])),
    putHistory: async (list) => void list.forEach((e) => history.set(e.key, structuredClone(e))),
    removeHistory: async (keys) => void keys.forEach((k) => history.delete(k)),
    listHistory: async () => [...history.values()].map(({ key, used_at }) => ({ key, used_at })),
    historyKeys: async () => [...history.keys()],
    get: async (key) => entries.get(key),
    put: async (entry) => void entries.set(entry.key, structuredClone(entry)),
    remove: async (keys) => void keys.forEach((k) => entries.delete(k)),
    list: async () => [...entries.values()].map(({ key, scope, used_at }) => ({ key, scope, used_at })),
  };
}

// Separate meta store lets LRU and scope eviction run without deserialising full snapshots.
export function indexedDbStorage(factory: IDBFactory | undefined = globalThis.indexedDB): CacheStorage | null {
  const db = openDb(factory, DB_NAME, DB_VERSION, (d) => {
    d.createObjectStore(ENTRIES, { keyPath: 'key' });
    d.createObjectStore(META, { keyPath: 'key' });
    d.createObjectStore(HISTORY, { keyPath: 'key' });
  });
  if (!db) return null;
  return {
    async get(key) {
      const d = await db();
      return wrap(d.transaction(ENTRIES, 'readonly').objectStore(ENTRIES).get(key));
    },
    async put(entry) {
      const d = await db();
      const tx = d.transaction([ENTRIES, META], 'readwrite');
      tx.objectStore(ENTRIES).put(entry);
      const meta: CacheMeta = { key: entry.key, scope: entry.scope, used_at: entry.used_at };
      tx.objectStore(META).put(meta);
      await done(tx);
    },
    async remove(keys) {
      const d = await db();
      const tx = d.transaction([ENTRIES, META], 'readwrite');
      for (const k of keys) {
        tx.objectStore(ENTRIES).delete(k);
        tx.objectStore(META).delete(k);
      }
      await done(tx);
    },
    async getHistory(keys) {
      const d = await db();
      const store = d.transaction(HISTORY, 'readonly').objectStore(HISTORY);
      const got = await Promise.all(keys.map((k) => wrap(store.get(k))));
      return got.filter((e) => e !== undefined);
    },
    async putHistory(entries) {
      const d = await db();
      const tx = d.transaction(HISTORY, 'readwrite');
      for (const e of entries) tx.objectStore(HISTORY).put(e);
      await done(tx);
    },
    async removeHistory(keys) {
      const d = await db();
      const tx = d.transaction(HISTORY, 'readwrite');
      for (const k of keys) tx.objectStore(HISTORY).delete(k);
      await done(tx);
    },
    async listHistory() {
      const d = await db();
      const all = await wrap(
        d.transaction(HISTORY, 'readonly').objectStore(HISTORY).getAll() as IDBRequest<HistoryEntry[]>,
      );
      return all.map(({ key, used_at }) => ({ key, used_at }));
    },
    async historyKeys() {
      const d = await db();
      const keys = await wrap(d.transaction(HISTORY, 'readonly').objectStore(HISTORY).getAllKeys());
      return keys.filter((k) => typeof k === 'string');
    },
    async list() {
      const d = await db();
      return wrap(d.transaction(META, 'readonly').objectStore(META).getAll() as IDBRequest<CacheMeta[]>);
    },
  };
}
