/**
 * Local crash protection for the editor (ARCHITECTURE §6.2): the working copy is written to IndexedDB
 * every few seconds while dirty; the server autosave runs at most once a minute.
 */
const DB = 'mp-drafts';
const STORE = 'drafts';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const r = fn(db.transaction(STORE, mode).objectStore(STORE));
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export interface LocalDraft {
  savedAt: number;
  title: string;
  excerpt: string;
  content: unknown;
}
export const draftKey = (siteId: number, idOrType: number | string) => `${siteId}:${idOrType}`;
export const readDraft = (key: string) => tx<LocalDraft | undefined>('readonly', (s) => s.get(key));
export const writeDraft = (key: string, d: LocalDraft) => tx('readwrite', (s) => s.put(d, key));
export const clearDraft = (key: string) => tx('readwrite', (s) => s.delete(key));
