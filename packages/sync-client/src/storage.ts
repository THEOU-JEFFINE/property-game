/**
 * Where a browser keeps its seat tokens (docs/stage1-design.md §13):
 * localStorage["pg:seat:<gameId>"] = seatToken, localStorage["pg:code:<code>"] = gameId,
 * sessionStorage["pg:clientId"] = clientId. Node uses memoryStorage().
 */
export interface SeatStorage {
  getSeatToken(gameId: string): string | null;
  setSeatToken(gameId: string, token: string): void;
  getGameId(code: string): string | null;
  setGameId(code: string, gameId: string): void;
  getClientId(): string | null;
  setClientId(id: string): void;
}

export const StorageKeys = {
  seat: (gameId: string) => `pg:seat:${gameId}`,
  code: (code: string) => `pg:code:${code}`,
  clientId: "pg:clientId",
} as const;

/** The part of the Web Storage API we use. */
export interface KeyValue {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function safe(kv: KeyValue): KeyValue {
  // Private mode and full quotas throw; losing a write only costs a recovery link.
  return {
    getItem: (k) => {
      try {
        return kv.getItem(k);
      } catch {
        return null;
      }
    },
    setItem: (k, v) => {
      try {
        kv.setItem(k, v);
      } catch {
        /* ignore */
      }
    },
  };
}

export function kvStorage(local: KeyValue, session: KeyValue): SeatStorage {
  const l = safe(local);
  const s = safe(session);
  return {
    getSeatToken: (g) => l.getItem(StorageKeys.seat(g)),
    setSeatToken: (g, t) => l.setItem(StorageKeys.seat(g), t),
    getGameId: (c) => l.getItem(StorageKeys.code(c)),
    setGameId: (c, g) => l.setItem(StorageKeys.code(c), g),
    getClientId: () => s.getItem(StorageKeys.clientId),
    setClientId: (id) => s.setItem(StorageKeys.clientId, id),
  };
}

export function memoryKv(): KeyValue & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) };
}

export const memoryStorage = (): SeatStorage => kvStorage(memoryKv(), memoryKv());

interface BrowserStorageGlobals {
  document?: unknown;
  localStorage?: KeyValue;
  sessionStorage?: KeyValue;
}

/** Web Storage in a browser, memory elsewhere (Node, workers, SSR). */
export function defaultStorage(): SeatStorage {
  const g = globalThis as BrowserStorageGlobals;
  try {
    // Only in a page: Node 26 also has a localStorage global, which we do not want for bots.
    if (g.document !== undefined && g.localStorage && g.sessionStorage) return kvStorage(g.localStorage, g.sessionStorage);
  } catch {
    /* storage access can throw (blocked cookies) */
  }
  return memoryStorage();
}
