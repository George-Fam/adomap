// IndexedDB helpers shared by the snapshot cache and the widget lock.

/**
 * Opens the database `name` at `version` on first use, `upgrade` creating its stores, and keeps
 * it open. A failed open is not kept: the next use tries again. Null without IndexedDB.
 */
export function openDb(
  factory: IDBFactory | undefined,
  name: string,
  version: number,
  upgrade: (db: IDBDatabase) => void,
): (() => Promise<IDBDatabase>) | null {
  if (!factory) return null;
  let opened: Promise<IDBDatabase> | null = null;
  return () =>
    (opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(name, version);
      req.onupgradeneeded = () => upgrade(req.result);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('indexeddb'));
      req.onblocked = () => reject(new Error('indexeddb blocked'));
    }).catch((e: unknown) => {
      opened = null;
      throw e;
    }));
}

/** The result of `req`. */
export function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('indexeddb'));
  });
}

/** Resolves once `tx` is committed; rejects if it fails or is aborted. */
export function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('indexeddb'));
    tx.onabort = () => reject(tx.error ?? new Error('indexeddb'));
  });
}
