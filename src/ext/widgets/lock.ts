import { done, openDb } from '../idb';

// Origin-scoped across widget frames and best-effort: falls back to IndexedDB leases on plain HTTP (where a dead frame blocks until expiry), or runs unlocked if both fail.
export interface Lease {
  name: string;
  owner: string;
  expires: number;
}

export function claim(current: Lease | undefined, name: string, owner: string, now: number, ttl: number): Lease | null {
  if (current && current.owner !== owner && current.expires > now) return null;
  return { name, owner, expires: now + ttl };
}

// Implementations must execute each method atomically.
export interface LockStore {
  tryClaim(name: string, owner: string, now: number, ttl: number): Promise<boolean>;
  release(name: string, owner: string): Promise<void>;
}

export function memoryLockStore(): LockStore & { leases: Map<string, Lease> } {
  const leases = new Map<string, Lease>();
  return {
    leases,
    async tryClaim(name, owner, now, ttl) {
      const next = claim(leases.get(name), name, owner, now, ttl);
      if (next) leases.set(name, next);
      return next !== null;
    },
    async release(name, owner) {
      if (leases.get(name)?.owner === owner) leases.delete(name);
    },
  };
}

const DB_NAME = 'adomap.ext.locks';
const LEASES = 'leases';

// Separate DB avoids changing the hub's cache schema; a single readwrite transaction guarantees cross-frame atomicity.
export function indexedDbLockStore(factory: IDBFactory | undefined = globalThis.indexedDB): LockStore | null {
  const open = openDb(factory, DB_NAME, 1, (d) => d.createObjectStore(LEASES, { keyPath: 'name' }));
  if (!open) return null;
  const db = open;
  async function update<T>(name: string, step: (cur: Lease | undefined, store: IDBObjectStore) => T): Promise<T> {
    const tx = (await db()).transaction(LEASES, 'readwrite');
    const store = tx.objectStore(LEASES);
    let out: T | undefined;
    store.get(name).onsuccess = (e) => {
      out = step((e.target as IDBRequest<Lease | undefined>).result, store);
    };
    await done(tx);
    return out as T;
  }
  return {
    tryClaim: (name, owner, now, ttl) =>
      update(name, (cur, store) => {
        const next = claim(cur, name, owner, now, ttl);
        if (next) store.put(next);
        return next !== null;
      }),
    release: (name, owner) =>
      update(name, (cur, store) => {
        if (cur?.owner === owner) store.delete(name);
      }),
  };
}

export type WebLocks = Pick<LockManager, 'request'>;

export interface LockOptions {
  locks?: WebLocks | null;
  store?: LockStore | null;
  now?: () => number;
  ttlMs?: number;
  pollMs?: number;
  sleep?: (ms: number, wake: Promise<void>) => Promise<void>;
  channel?: { post(name: string): void; listen(cb: (name: string) => void): () => void } | null;
}

export interface SharedLock {
  run<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

// Renew at 1/3 of TTL so two missed renewals still beat expiry.
const RENEW_SHARE = 3;
const CHANNEL = 'adomap.ext.locks';

function defaultSleep(ms: number, wake: Promise<void>): Promise<void> {
  return Promise.race([new Promise<void>((r) => setTimeout(r, ms)), wake]);
}

function broadcast(): LockOptions['channel'] {
  if (typeof BroadcastChannel === 'undefined') return null;
  try {
    const bc = new BroadcastChannel(CHANNEL);
    return {
      post: (name) => bc.postMessage(name),
      listen(cb) {
        const on = (e: MessageEvent): void => {
          if (typeof e.data === 'string') cb(e.data);
        };
        bc.addEventListener('message', on);
        return () => bc.removeEventListener('message', on);
      },
    };
  } catch {
    return null;
  }
}

let seq = 0;

// Undefined outside a secure context (e.g. plain HTTP Server).
function webLocks(): WebLocks | undefined {
  return (globalThis.navigator as { locks?: WebLocks } | undefined)?.locks;
}

export function createSharedLock(opts: LockOptions = {}): SharedLock {
  const locks = opts.locks === undefined ? webLocks() : opts.locks;
  const store = opts.store === undefined ? indexedDbLockStore() : opts.store;
  const now = opts.now ?? Date.now;
  const ttl = opts.ttlMs ?? 30_000;
  const poll = opts.pollMs ?? 400;
  const sleep = opts.sleep ?? defaultSleep;
  // Opened on first use: only the lease fallback needs it, never the Web Locks path.
  let opened: LockOptions['channel'] | undefined = opts.channel;
  const channel = (): LockOptions['channel'] => (opened === undefined ? (opened = broadcast()) : opened);
  const page = Math.random().toString(36).slice(2, 10);
  let warned = false;
  const warn = (): void => {
    if (warned) return;
    warned = true;
    console.warn('adomap: the widget lock is unavailable; widgets fetch without taking turns.');
  };

  async function leased<T>(name: string, fn: () => Promise<T>): Promise<T> {
    if (!store) return fn();
    seq += 1;
    const owner = `${page}-${seq}`;
    let held: boolean;
    try {
      for (;;) {
        if (await store.tryClaim(name, owner, now(), ttl)) break;
        let stop = (): void => undefined;
        const wake = new Promise<void>((resolve) => {
          stop = channel()?.listen((n) => n === name && resolve()) ?? stop;
        });
        await sleep(poll + Math.floor(Math.random() * poll), wake);
        stop();
      }
      held = true;
    } catch {
      warn();
      held = false;
    }
    if (!held) return fn();
    const timer = setInterval(
      () => void store.tryClaim(name, owner, now(), ttl).catch(() => undefined),
      Math.max(1, Math.floor(ttl / RENEW_SHARE)),
    );
    try {
      return await fn();
    } finally {
      clearInterval(timer);
      await store.release(name, owner).catch(() => warn());
      channel()?.post(name);
    }
  }

  return {
    async run<T>(name: string, fn: () => Promise<T>): Promise<T> {
      if (!locks) return leased(name, fn);
      let granted = false;
      try {
        return await locks.request(name, () => {
          granted = true;
          return fn();
        });
      } catch (e) {
        // `fn` failed: its error. Else the request itself was refused: the lease instead.
        if (granted) throw e;
        return leased(name, fn);
      }
    },
  };
}
