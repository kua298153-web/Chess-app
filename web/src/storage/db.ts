import type {
  CachedPositionAnalysis,
  PlayGameRecord,
  StoredGame,
} from '../types/chess.ts';

const DB_NAME = 'ashlok_chess_db';
const DB_VERSION = 2;
const GAMES_STORE = 'games';
const PLAY_STORE = 'play_state';
const ANALYSIS_CACHE_STORE = 'analysis_cache';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(GAMES_STORE)) {
        const store = db.createObjectStore(GAMES_STORE, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(PLAY_STORE)) {
        db.createObjectStore(PLAY_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(ANALYSIS_CACHE_STORE)) {
        const cacheStore = db.createObjectStore(ANALYSIS_CACHE_STORE, { keyPath: 'cacheKey' });
        cacheStore.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveGameToDb(game: StoredGame): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(GAMES_STORE, 'readwrite');
    tx.objectStore(GAMES_STORE).put(game);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadAllGamesFromDb(): Promise<StoredGame[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(GAMES_STORE, 'readonly');
    const req = tx.objectStore(GAMES_STORE).getAll();
    req.onsuccess = () => {
      const games = (req.result as StoredGame[]) ?? [];
      games.sort((a, b) => b.updatedAt - a.updatedAt);
      resolve(games);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function deleteGameFromDb(id: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(GAMES_STORE, 'readwrite');
    tx.objectStore(GAMES_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function savePlayStateToDb(record: PlayGameRecord): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(PLAY_STORE, 'readwrite');
    tx.objectStore(PLAY_STORE).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadPlayStateFromDb(): Promise<PlayGameRecord | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PLAY_STORE, 'readonly');
    const req = tx.objectStore(PLAY_STORE).get('current_play_game');
    req.onsuccess = () => resolve((req.result as PlayGameRecord) ?? null);
    req.onerror = () => reject(req.error);
  });
}

export async function loadAnalysisCacheEntries(): Promise<CachedPositionAnalysis[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ANALYSIS_CACHE_STORE, 'readonly');
    const req = tx.objectStore(ANALYSIS_CACHE_STORE).getAll();
    req.onsuccess = () => resolve((req.result as CachedPositionAnalysis[]) ?? []);
    req.onerror = () => reject(req.error);
  });
}

export async function putAnalysisCacheEntry(entry: CachedPositionAnalysis): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(ANALYSIS_CACHE_STORE, 'readwrite');
    tx.objectStore(ANALYSIS_CACHE_STORE).put(entry);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function clearAnalysisCacheDb(): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(ANALYSIS_CACHE_STORE, 'readwrite');
    tx.objectStore(ANALYSIS_CACHE_STORE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
