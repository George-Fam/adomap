import type { LoadedMark, MarkStore } from '../api/client';
import type { Iteration } from '../api/generated/Iteration';
import type { KeptItem } from '../api/generated/KeptItem';
import type { ReadMark } from '../api/generated/ReadMark';
import { hashScope } from '../domain/hash';
import { done, openDb, wrap } from './idb';
import { accountPrefix } from './snapshotCache';

export const MARKS_MAX = 20;

// Its own database: another open tab can still use an earlier version of the cache database, which would block an upgrade.
const DB_NAME = 'adomap.ext.marks';
const DB_VERSION = 1;
const MARKS = 'marks';
const BY_AGE = 'saved_at';

// Never store a token, an auth header, an item title or a user name here.
export interface MarkEntry {
  key: string;
  saved_at: number;
  mark: ReadMark;
}

export interface MarkStorage {
  get(key: string): Promise<unknown>;
  put(entry: MarkEntry): Promise<void>;
  remove(keys: string[]): Promise<void>;
  keysOldestFirst(): Promise<string[]>;
}

export function indexedDbMarks(factory: IDBFactory | undefined = globalThis.indexedDB): MarkStorage | null {
  const db = openDb(factory, DB_NAME, DB_VERSION, (d) => {
    d.createObjectStore(MARKS, { keyPath: 'key' }).createIndex(BY_AGE, BY_AGE);
  });
  if (!db) return null;
  return {
    async get(key) {
      return wrap((await db()).transaction(MARKS, 'readonly').objectStore(MARKS).get(key));
    },
    async put(entry) {
      const tx = (await db()).transaction(MARKS, 'readwrite');
      tx.objectStore(MARKS).put(entry);
      await done(tx);
    },
    async remove(keys) {
      const tx = (await db()).transaction(MARKS, 'readwrite');
      for (const k of keys) tx.objectStore(MARKS).delete(k);
      await done(tx);
    },
    async keysOldestFirst() {
      const keys = await wrap(
        (await db()).transaction(MARKS, 'readonly').objectStore(MARKS).index(BY_AGE).getAllKeys(),
      );
      return keys.filter((k) => typeof k === 'string');
    },
  };
}

const CATEGORIES: ReadonlySet<unknown> = new Set(['proposed', 'in_progress', 'resolved', 'completed', 'removed']);

const text = (v: unknown): v is string => typeof v === 'string';
const orNull = (v: unknown, ok: (v: unknown) => boolean): boolean => v === null || ok(v);

function isItem(v: unknown): boolean {
  const it = v as Partial<KeptItem> | null;
  return (
    !!it &&
    Number.isSafeInteger(it.id) &&
    [it.item_type, it.state, it.iteration].every(text) &&
    CATEGORIES.has(it.state_category) &&
    orNull(it.points, Number.isFinite) &&
    typeof it.blocked === 'boolean' &&
    (it.team === undefined || text(it.team))
  );
}

function isSprint(v: unknown): boolean {
  const s = v as Partial<Iteration> | null;
  return !!s && text(s.path) && text(s.name) && orNull(s.start, text) && orNull(s.finish, text);
}

function isOutcome(v: unknown): boolean {
  const o = v as Partial<Record<'kind' | 'day', unknown>> | null;
  if (o?.kind === 'date') return text(o.day) && !Number.isNaN(Date.parse(o.day));
  return o?.kind === 'beyond' || o?.kind === 'done' || o?.kind === 'none';
}

// Every entry is checked: one broken entry would show false changes or stop the comparison.
function isMark(v: unknown): v is ReadMark {
  const m = v as Partial<ReadMark> | null;
  return (
    !!m &&
    m.format === 1 &&
    [m.read_at, m.as_of].every((t) => typeof t === 'string' && !Number.isNaN(Date.parse(t))) &&
    typeof m.rules === 'string' &&
    typeof m.forecast?.measure === 'string' &&
    isOutcome(m.forecast.outcome) &&
    Array.isArray(m.items) &&
    m.items.every(isItem) &&
    Array.isArray(m.sprints) &&
    m.sprints.every(isSprint)
  );
}

export interface MarkOwner {
  serverUrl: string;
  collection: string;
  userId: string;
}

// Accounts are kept apart by the same prefix as the cached data. Without a user id nobody could tell whose copy it is.
export function createMarkStore(storage: MarkStorage | null, owner: () => MarkOwner, now: () => number): MarkStore {
  const keyOf = (projectId: string, team: string): string | null => {
    const { serverUrl, collection, userId } = owner();
    const account = accountPrefix(userId);
    return account && `${account}${hashScope(JSON.stringify([serverUrl, collection, projectId, team.trim()]))}`;
  };
  return {
    async load(projectId, team): Promise<LoadedMark> {
      const key = keyOf(projectId, team);
      if (!storage || !key) return { canKeep: false };
      try {
        const entry = (await storage.get(key)) as Partial<MarkEntry> | undefined;
        if (entry === undefined) return { canKeep: true, mark: null };
        if (isMark(entry.mark)) return { canKeep: true, mark: entry.mark };
        await storage.remove([key]);
        return { canKeep: true, mark: null };
      } catch {
        return { canKeep: false };
      }
    },
    async save(projectId, team, mark): Promise<boolean> {
      const key = keyOf(projectId, team);
      if (!storage || !key) return false;
      try {
        await storage.put({ key, saved_at: now(), mark });
      } catch {
        return false;
      }
      try {
        const keys = await storage.keysOldestFirst();
        const extra = keys.filter((k) => k !== key).slice(0, Math.max(0, keys.length - MARKS_MAX));
        if (extra.length > 0) await storage.remove(extra);
      } catch {
        /* the copy itself is saved; the next save tidies up */
      }
      return true;
    },
  };
}
