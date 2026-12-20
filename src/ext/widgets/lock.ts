import { done, openDb } from '../idb';

/**
 * A lock shared by the widget frames of a dashboard: each widget runs in its own frame (its own
 * page), but all of them are pages of the extension's origin. In a secure context (Azure DevOps
 * Services, a Server over HTTPS) it is a Web Lock (`navigator.locks`): the browser grants it to
 * one frame at a time and frees it when the frame goes away.
 *
 * A Server over plain HTTP has no `navigator.locks`: the lock is then a lease record in IndexedDB.
 * A frame takes it when it is free or expired, renews it while it works, and deletes it when done.
 * A frame that dies holding it (closed dashboard, crash) blocks the others until the lease expires.
 * A frame waiting polls, and wakes early when a `BroadcastChannel` message says the lock was
 * released.
 *
 * The scope is the browser profile's origin, so it is stricter than one dashboard: two dashboards
 * open at once take turns too. Best effort: without either, or when the lease store fails, the
 * work runs without the lock.
 */

/** A held lock: who holds it, and until when (milliseconds since the epoch). */
export interface Lease {
  name: string;
  owner: string;
  expires: number;
}

/** The lease after `owner` asked for `name` at `now`: taken or renewed, or null while another holds it. */
export function claim(current: Lease | undefined, name: string, owner: string, now: number, ttl: number): Lease | null {
  if (current && current.owner !== owner && current.expires > now) return null;
  return { name, owner, expires: now + ttl };
}

/** Where the leases are kept: IndexedDB in the page, a map in tests. Each call is atomic. */
export interface LockStore {
  /** Takes or renews the lease (`claim`); false while another owner holds it. */
  tryClaim(name: string, owner: string, now: number, ttl: number): Promise<boolean>;
  /** Drops the lease if `owner` holds it. */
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

/**
 * Leases in their own IndexedDB database (not the snapshot cache's, so the hub's cache schema does
 * not change). A read and a write in one `readwrite` transaction: IndexedDB runs such transactions
 * on one store one after the other, across frames, so a claim is atomic. Null without IndexedDB.
 */
export function indexedDbLockStore(factory: IDBFactory | undefined = globalThis.indexedDB): LockStore | null {
  const open = openDb(factory, DB_NAME, 1, (d) => d.createObjectStore(LEASES, { keyPath: 'name' }));
  if (!open) return null;
  const db = open;
  /** Runs `step` on the lease of `name` in one transaction; resolves once it is committed. */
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

/** The part of the Web Locks API the lock uses. */
export type WebLocks = Pick<LockManager, 'request'>;

export interface LockOptions {
  /** Default: `navigator.locks` (undefined outside a secure context); null uses the lease only. */
  locks?: WebLocks | null;
  /** The lease store, without Web Locks. Default: IndexedDB; null runs everything without a lock. */
  store?: LockStore | null;
  /** Milliseconds since the epoch. */
  now?: () => number;
  /** How long a lease lasts without being renewed. */
  ttlMs?: number;
  /** How often a waiting frame asks again (a random part of it is added, so frames do not ask in step). */
  pollMs?: number;
  /** Waits `ms`, or less when `wake` fires (tests pass a fake). */
  sleep?: (ms: number, wake: Promise<void>) => Promise<void>;
  /** Tells the other frames that a lock was released, and hears them. Default a `BroadcastChannel`. */
  channel?: { post(name: string): void; listen(cb: (name: string) => void): () => void } | null;
}

export interface SharedLock {
  /** Runs `fn` while holding the lock `name`; waits for it first. Releases it however `fn` ends. */
  run<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

/** Renewed this often while held: a third of the lease, so two renewals may fail before it expires. */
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

/** `navigator.locks`, or undefined outside a secure context (plain HTTP) or without `navigator`. */
function webLocks(): WebLocks | undefined {
  return (globalThis.navigator as { locks?: WebLocks } | undefined)?.locks;
}

/**
 * The lock shared across the widget frames. Each `run` is its own owner (a Web Lock request, or a
 * lease owner), so runs in one frame take turns too.
 */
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

  /** Runs `fn` under the lease of `name`. */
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
