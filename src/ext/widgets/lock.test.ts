import { describe, expect, it, vi } from 'vitest';
import { claim, createSharedLock, memoryLockStore, type LockStore } from './lock';

const quick = { pollMs: 1, channel: null, sleep: () => new Promise<void>((r) => setTimeout(r, 1)) };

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
    await expect(createSharedLock({ store: null }).run('n', async () => 1)).resolves.toBe(1);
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
    const a = createSharedLock({ store, channel, sleep });
    const b = createSharedLock({ store, channel, sleep });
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
