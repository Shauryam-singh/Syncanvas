import type { OpEnvelope } from '@syncanvas/shared';

export interface StoredOutboxEntry {
  id: string;
  scope: string;
  envelope: OpEnvelope;
  undoable: boolean;
  sent: boolean;
  queuedAt: number;
}

/**
 * Durable storage for unacknowledged operations.
 *
 * The in-memory outbox survives a dropped socket, but a page reload used to
 * lose every offline edit. IndexedDB keeps them keyed by envelope id until the
 * gateway acknowledges them, so a reload replays the same idempotent envelopes
 * and the CRDT `seen` set prevents duplicates.
 */
export interface OutboxStore {
  load(scope: string): Promise<StoredOutboxEntry[]>;
  put(entry: StoredOutboxEntry): Promise<void>;
  delete(ids: readonly string[]): Promise<void>;
  markSent(ids: readonly string[], sent: boolean): Promise<void>;
}

const DB_NAME = 'syncanvas-outbox';
const DB_VERSION = 1;
const STORE_NAME = 'pending';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('scope', 'scope', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Could not open outbox database'));
  });
}

function run<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, mode);
    const request = work(tx.objectStore(STORE_NAME));
    let result: T;
    request.onsuccess = () => {
      result = request.result;
    };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error ?? new Error('Outbox transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('Outbox transaction aborted'));
  });
}

/** Returns `null` when IndexedDB is unavailable (private mode, SSR, tests). */
export function createIndexedDbOutbox(): OutboxStore | null {
  if (typeof indexedDB === 'undefined') return null;
  return {
    async load(scope) {
      const db = await openDb();
      try {
        return await run<StoredOutboxEntry[]>(db, 'readonly', (store) =>
          store.index('scope').getAll(scope),
        );
      } finally {
        db.close();
      }
    },
    async put(entry) {
      const db = await openDb();
      try {
        await run(db, 'readwrite', (store) => store.put(entry));
      } finally {
        db.close();
      }
    },
    async delete(ids) {
      if (ids.length === 0) return;
      const db = await openDb();
      try {
        await run(db, 'readwrite', (store) => {
          for (const id of ids) store.delete(id);
          return store.count();
        });
      } finally {
        db.close();
      }
    },
    async markSent(ids, sent) {
      if (ids.length === 0) return;
      const db = await openDb();
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          for (const id of ids) {
            const get = store.get(id);
            get.onsuccess = () => {
              const entry = get.result as StoredOutboxEntry | undefined;
              if (entry && entry.sent !== sent) store.put({ ...entry, sent });
            };
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error('Outbox update failed'));
          tx.onabort = () => reject(tx.error ?? new Error('Outbox update aborted'));
        });
      } finally {
        db.close();
      }
    },
  };
}

/** A synchronous in-memory outbox, used by tests and as a fallback. */
export function createMemoryOutbox(): OutboxStore {
  const entries = new Map<string, StoredOutboxEntry>();
  return {
    async load(scope) {
      return [...entries.values()].filter((entry) => entry.scope === scope);
    },
    async put(entry) {
      entries.set(entry.id, entry);
    },
    async delete(ids) {
      for (const id of ids) entries.delete(id);
    },
    async markSent(ids, sent) {
      for (const id of ids) {
        const entry = entries.get(id);
        if (entry) entries.set(id, { ...entry, sent });
      }
    },
  };
}
