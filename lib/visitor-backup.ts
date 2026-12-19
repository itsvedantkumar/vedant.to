// Copies of the visitor id that the page script (instrumentation-client.ts)
// keeps in browser storage: localStorage, IndexedDB and Cache Storage. When a
// browser loses the `vid` cookie but keeps one of these, the old id comes back
// (resolveVisitorId) and the server's cookie is set to it again. Every store
// is passed in, so tests run without a browser; a blocked or missing store is
// skipped and nothing here ever throws to the page.
import { bounded } from '@/lib/visitor-facts';
import { isVisitorId } from '@/lib/visitor-id';

/** One place an id copy lives. Either method may throw or reject; it is then skipped. */
export type IdStore = {
  read(): Promise<string | null> | string | null;
  write(id: string): Promise<void> | void;
};

const KEY = 'vid';
const IDB_NAME = 'v';
const IDB_STORE = 'k';
const CACHE_NAME = 'v';
// Same-origin and never requested: the cache answers it, the network never sees it.
const CACHE_URL = '/__v';

/** The id copy in localStorage under `vid`. `storage` may throw where storage is blocked. */
export function localStore(storage: () => Pick<Storage, 'getItem' | 'setItem'>): IdStore {
  return {
    read: () => storage().getItem(KEY),
    write: (id) => storage().setItem(KEY, id),
  };
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** The id copy in IndexedDB: database `v`, store `k`, key `vid`. */
export function indexedStore(factory: () => IDBFactory): IdStore {
  const open = (): Promise<IDBDatabase> => {
    const req = factory().open(IDB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
    return request(req);
  };
  const withStore = async <T>(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => IDBRequest<T>
  ): Promise<T> => {
    const db = await open();
    try {
      return await request(run(db.transaction(IDB_STORE, mode).objectStore(IDB_STORE)));
    } finally {
      db.close();
    }
  };
  return {
    read: async () => {
      const value = await withStore('readonly', (store) => store.get(KEY));
      return typeof value === 'string' ? value : null;
    },
    write: async (id) => {
      await withStore('readwrite', (store) => store.put(id, KEY));
    },
  };
}

type CacheLike = {
  match(url: string): Promise<{ text(): Promise<string> } | undefined>;
  put(url: string, response: Response): Promise<void>;
};

/** The id copy in Cache Storage: cache `v`, a synthetic response for `/__v`. */
export function cacheStore(
  caches: () => { open(name: string): Promise<CacheLike> }
): IdStore {
  return {
    read: async () => {
      const hit = await (await caches().open(CACHE_NAME)).match(CACHE_URL);
      return hit ? hit.text() : null;
    },
    write: async (id) => {
      await (
        await caches().open(CACHE_NAME)
      ).put(CACHE_URL, new Response(id, { headers: { 'content-type': 'text/plain' } }));
    },
  };
}

/** The three stores of this browser; one the browser lacks is skipped when used. */
export function browserStores(win: Window): IdStore[] {
  return [
    localStore(() => win.localStorage),
    indexedStore(() => win.indexedDB),
    cacheStore(() => win.caches),
  ];
}

// What a store that threw, rejected or ran out of time answered.
const NO_ANSWER = Symbol('no answer');

/**
 * Milliseconds since 1970 a UUIDv7 was made at; Infinity for an id without a
 * time (a random UUIDv4), so a dated id always counts as older.
 */
function madeAt(id: string): number {
  return id[14] === '7' ? parseInt(id.slice(0, 8) + id.slice(9, 13), 16) : Infinity;
}

export type Resolution = {
  /** The reader's id from now on; null when neither the cookie nor a store holds one. */
  id: string | null;
  /** True when a stored copy replaced the cookie's id (or its missing cookie). */
  restored: boolean;
  /** The cookie's id that a stored copy replaced, else null. */
  replaced: string | null;
  /** Settles once every write has finished, failed or timed out. Never rejects. */
  saved: Promise<void>;
};

/**
 * The reader's id: the oldest valid stored copy (by its UUIDv7 time, then
 * store order), else the cookie's id. Stores that answered and hold anything
 * else are given the id, and `setCookie` is called when the cookie differs.
 * Reads share `budgetMs` (the page waits on them); a store that has not
 * answered by then is ignored and left alone, since its copy may be the old
 * one. Each write is bounded by `writeMs`. Never throws.
 */
export async function resolveVisitorId({
  cookieId,
  stores,
  setCookie,
  budgetMs = 300,
  writeMs = 500,
}: {
  cookieId: string | null;
  stores: IdStore[];
  setCookie: (id: string) => void;
  budgetMs?: number;
  writeMs?: number;
}): Promise<Resolution> {
  const cookie = isVisitorId(cookieId) ? cookieId : null;
  const reads = await Promise.all(
    stores.map((store) => bounded(() => store.read(), budgetMs, NO_ANSWER))
  );
  let backup: string | null = null;
  for (const value of reads) {
    if (isVisitorId(value) && (backup === null || madeAt(value) < madeAt(backup))) {
      backup = value;
    }
  }
  const id = backup ?? cookie;
  if (id === null)
    return { id, restored: false, replaced: null, saved: Promise.resolve() };
  const writes = stores
    .filter((_, i) => reads[i] !== NO_ANSWER && reads[i] !== id)
    .map((store) => bounded(() => store.write(id), writeMs, NO_ANSWER));
  if (id !== cookie) {
    try {
      setCookie(id);
    } catch {
      // Cookies blocked: the stores still carry the id to the next load.
    }
  }
  const restored = backup !== null && backup !== cookie;
  return {
    id,
    restored,
    replaced: restored ? cookie : null,
    saved: Promise.all(writes).then(() => {}),
  };
}
