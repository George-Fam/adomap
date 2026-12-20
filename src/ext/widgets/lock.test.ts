import { afterEach, describe, expect, it, vi } from 'vitest';
import { claim, createSharedLock, memoryLockStore, type LockStore, type WebLocks } from './lock';

const quick = { locks: null, pollMs: 1, channel: null, sleep: () => new Promise<void>((r) => setTimeout(r, 1)) };

describe('lease', () => {
  it('is taken when free, expired or already ours, refused while another holds it', () => {
    expect(claim(undefined, 'n', 'a', 100, 10)).toEqual({ name: 'n', owner: 'a', expires: 110 });
    const held = { name: 'n', owner: 'a', expires: 110 };
    expect(claim(held, 'n', 'b', 109, 10)).toBeNull();
    expect(claim(held, 'n', 'b', 110, 10)).toEqual({ name: 'n', owner: 'b', expires: 120 });
    expect(claim(held, 'n', 'a', 105, 10)).toEqual({ name: 'n', owner: 'a', expires: 115 });
  });
});

describe('shared lock', () => {
  it('runs one at a time across frames sharing the store, and frees the lock however a run ends', async () => {
    const store = memoryLockStore();
    // Two frames: two locks over one store.
    const frames = [createSharedLock({ store, ...quick }), createSharedLock({ store, ...quick })];
    let running = 0;
    let most = 0;
    const order: number[] = [];
    const work = (i: number) => async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 3));
      order.push(i);
      running -= 1;
      if (i === 2) throw new Error('failed');
      return i;
    };
    const runs = [0, 1, 2, 3].map((i) => frames[i % 2]!.run('history', work(i)));
    const results = await Promise.allSettled(runs);
    expect(most).toBe(1);
    expect(order.sort()).toEqual([0, 1, 2, 3]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'rejected', 'fulfilled']);
    expect(store.leases.size).toBe(0);
  });

  it('does not wait on another lock name', async () => {
    const store = memoryLockStore();
    const lock = createSharedLock({ store, ...quick });
    let release: () => void = () => undefined;
    const slow = lock.run('a', () => new Promise<void>((r) => (release = r)));
    await expect(lock.run('b', async () => 'b')).resolves.toBe('b');
    release();
    await slow;
  });

  it('takes over a lease its holder stopped renewing', async () => {
    const store = memoryLockStore();
    let t = 1_000;
    store.leases.set('n', { name: 'n', owner: 'gone', expires: t + 50 });
    const lock = createSharedLock({
      locks: null,
      store,
      now: () => t,
      ttlMs: 50,
      channel: null,
      sleep: async () => {
        t += 20;
      },
    });
    await expect(lock.run('n', async () => 'mine')).resolves.toBe('mine');
    expect(t).toBeGreaterThanOrEqual(1_050);
  });

  it('runs without the lock when there is no store or it fails', async () => {
    await expect(createSharedLock({ locks: null, store: null }).run('n', async () => 1)).resolves.toBe(1);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const broken: LockStore = {
      tryClaim: () => Promise.reject(new Error('indexeddb')),
      release: () => Promise.reject(new Error('indexeddb')),
    };
    await expect(createSharedLock({ store: broken, ...quick }).run('n', async () => 2)).resolves.toBe(2);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('wakes a waiting frame when the holder says it released', async () => {
    const store = memoryLockStore();
    const listeners = new Set<(n: string) => void>();
    const channel = {
      post: (n: string) => listeners.forEach((cb) => cb(n)),
      listen: (cb: (n: string) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    };
    // Polls never end on their own: only the message wakes the waiter.
    const sleep = (_ms: number, wake: Promise<void>) => wake;
    const a = createSharedLock({ locks: null, store, channel, sleep });
    const b = createSharedLock({ locks: null, store, channel, sleep });
    let release: () => void = () => undefined;
    const first = a.run('n', () => new Promise<void>((r) => (release = r)));
    await Promise.resolve();
    const second = b.run('n', async () => 'second');
    await new Promise((r) => setTimeout(r, 5));
    release();
    await first;
    await expect(second).resolves.toBe('second');
  });
});

/** Web Locks in memory: one queue per name, as the browser grants a lock to one request at a time. */
function fakeLocks(): WebLocks & { requested: string[] } {
  const tails = new Map<string, Promise<unknown>>();
  const requested: string[] = [];
  const request = (name: string, cb: () => Promise<unknown>): Promise<unknown> => {
    requested.push(name);
    const run = (tails.get(name) ?? Promise.resolve()).then(cb);
    tails.set(
      name,
      run.catch(() => undefined),
    );
    return run;
  };
  return { request: request as unknown as WebLocks['request'], requested };
}

describe('shared lock over Web Locks', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('takes navigator.locks when the page has it, else the lease (plain HTTP has none)', async () => {
    const locks = fakeLocks();
    vi.stubGlobal('navigator', { locks });
    const store = memoryLockStore();
    const claims = vi.spyOn(store, 'tryClaim');
    await expect(createSharedLock({ store, ...quick, locks: undefined }).run('n', async () => 1)).resolves.toBe(1);
    expect(locks.requested).toEqual(['n']);
    expect(claims).not.toHaveBeenCalled();

    vi.stubGlobal('navigator', {});
    await expect(createSharedLock({ store, ...quick, locks: undefined }).run('n', async () => 2)).resolves.toBe(2);
    expect(claims).toHaveBeenCalled();
    expect(store.leases.size).toBe(0);
  });

  it('runs one at a time across frames, and passes on the error of a run without running it again', async () => {
    const locks = fakeLocks();
    const store = memoryLockStore();
    const frames = [createSharedLock({ ...quick, locks, store }), createSharedLock({ ...quick, locks, store })];
    let running = 0;
    let most = 0;
    const calls: number[] = [];
    const work = (i: number) => async () => {
      calls.push(i);
      running += 1;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 3));
      running -= 1;
      if (i === 1) throw new Error('failed');
      return i;
    };
    const results = await Promise.allSettled([0, 1, 2].map((i) => frames[i % 2]!.run('history', work(i))));
    expect(most).toBe(1);
    expect(calls).toEqual([0, 1, 2]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(store.leases.size).toBe(0);
  });

  it('falls back to the lease when the browser refuses the request', async () => {
    const locks: WebLocks = { request: (() => Promise.reject(new Error('SecurityError'))) as WebLocks['request'] };
    const store = memoryLockStore();
    const claims = vi.spyOn(store, 'tryClaim');
    await expect(createSharedLock({ ...quick, locks, store }).run('n', async () => 'leased')).resolves.toBe('leased');
    expect(claims).toHaveBeenCalledTimes(1);
  });
});
