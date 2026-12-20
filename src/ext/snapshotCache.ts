import type { Snapshot } from '../api/generated/Snapshot';

/** A cached snapshot older than this is shown at once, then refreshed in the background. */
export const CACHE_FRESH_SECS = 15 * 60;
/** Keys kept; the least recently used is evicted first. */
export const CACHE_MAX_KEYS = 5;

const DB_NAME = 'adomap.ext.cache';
const DB_VERSION = 1;
const ENTRIES = 'entries';
const META = 'meta';

/** What is kept per key: the snapshot and when it was fetched. Never a token or a header. */
export interface CacheEntry {
  key: string;
  /** Collection, project and team: entries of one scope but another profile are dropped together. */
  scope: string;
  snapshot: Snapshot;
  /** Seconds since the epoch. */
  fetched_at: number;
  /** Milliseconds since the epoch of the last read or write, for LRU eviction. */
  used_at: number;
}

export type CacheMeta = Pick<CacheEntry, 'key' | 'scope' | 'used_at'>;

/** The storage under the cache: IndexedDB in the browser, a map in tests. */
export interface CacheStorage {
  get(key: string): Promise<unknown>;
  put(entry: CacheEntry): Promise<void>;
  remove(keys: string[]): Promise<void>;
  list(): Promise<CacheMeta[]>;
}

/** FNV-1a, 32 bits, as hex: identifies a profile and overlay in a key without storing them. */
export function hashText(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export interface SnapshotCache {
  /** The entry for `key`, marked as used; null when absent, corrupt or the storage fails. */
  read(key: string): Promise<CacheEntry | null>;
  /** Saves the entry, drops the other keys of its scope, keeps the last `CACHE_MAX_KEYS`. */
  write(entry: Omit<CacheEntry, 'used_at'>): Promise<void>;
  /** Drops every key of the scope. */
  dropScope(scope: string): Promise<void>;
}

/**
 * The snapshot cache over `storage`. Best effort: any failure is a miss or a no-op, with one
 * console warning per page load.
 */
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

/** An in-memory `CacheStorage` (tests). */
export function memoryCacheStorage(): CacheStorage & { entries: Map<string, CacheEntry> } {
  const entries = new Map<string, CacheEntry>();
  return {
    entries,
    get: async (key) => entries.get(key),
    put: async (entry) => void entries.set(entry.key, structuredClone(entry)),
    remove: async (keys) => void keys.forEach((k) => entries.delete(k)),
    list: async () => [...entries.values()].map(({ key, scope, used_at }) => ({ key, scope, used_at })),
  };
}

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('indexeddb'));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('indexeddb'));
    tx.onabort = () => reject(tx.error ?? new Error('indexeddb'));
  });
}

/**
 * The IndexedDB storage: `entries` holds the full entries, `meta` the small records the LRU
 * and scope rules read without loading the snapshots. Null when IndexedDB is missing.
 */
export function indexedDbStorage(factory: IDBFactory | undefined = globalThis.indexedDB): CacheStorage | null {
  if (!factory) return null;
  let opened: Promise<IDBDatabase> | null = null;
  const db = (): Promise<IDBDatabase> =>
    (opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        req.result.createObjectStore(ENTRIES, { keyPath: 'key' });
        req.result.createObjectStore(META, { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('indexeddb'));
      req.onblocked = () => reject(new Error('indexeddb blocked'));
    }).catch((e) => {
      opened = null;
      throw e;
    }));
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
    async list() {
      const d = await db();
      return wrap(d.transaction(META, 'readonly').objectStore(META).getAll() as IDBRequest<CacheMeta[]>);
    },
  };
}
