import type { FixedSearchResult } from '../engine/EngineManager.ts';
import type { CachedPositionAnalysis } from '../types/chess.ts';
import {
  clearAnalysisCacheDb,
  loadAnalysisCacheEntries,
  putAnalysisCacheEntry,
} from './db.ts';

/**
 * Normalizes a FEN string to the 4 transposition-relevant fields:
 * piece placement, side to move, castling rights, en passant square.
 */
export function normalizeFenCacheKey(fen: string): string {
  return fen.trim().split(/\s+/).slice(0, 4).join(' ');
}

export function buildCacheKey(fen: string, searchMoveUci = ''): string {
  return `${normalizeFenCacheKey(fen)}::${searchMoveUci}`;
}

export class PositionAnalysisCache {
  private map = new Map<string, CachedPositionAnalysis>();
  private hydrated = false;
  private maxEntries: number;
  private hits = 0;
  private misses = 0;

  constructor(maxEntries = 1500) {
    this.maxEntries = maxEntries;
  }

  async hydrateFromDb(): Promise<void> {
    if (this.hydrated || typeof indexedDB === 'undefined') return;
    try {
      const entries = await loadAnalysisCacheEntries();
      for (const e of entries) {
        const existing = this.map.get(e.cacheKey);
        if (!existing || e.depth > existing.depth || (e.depth === existing.depth && e.multiPv > existing.multiPv)) {
          this.map.set(e.cacheKey, e);
        }
      }
      this.hydrated = true;
    } catch {
      // Cache hydration is optional if IndexedDB is unavailable
    }
  }

  getStats(): { size: number; hits: number; misses: number } {
    return {
      size: this.map.size,
      hits: this.hits,
      misses: this.misses,
    };
  }

  resetCounters(): void {
    this.hits = 0;
    this.misses = 0;
  }

  get(fen: string, minDepth: number, minMultiPv: number, searchMoveUci = ''): FixedSearchResult | null {
    const key = buildCacheKey(fen, searchMoveUci);
    const entry = this.map.get(key);
    if (!entry) {
      this.misses++;
      return null;
    }
    if (entry.depth >= minDepth && entry.multiPv >= minMultiPv && entry.lines.length > 0) {
      this.hits++;
      return {
        bestmove: entry.bestmove,
        lines: entry.lines.slice(0, minMultiPv),
      };
    }
    this.misses++;
    return null;
  }

  set(fen: string, depth: number, multiPv: number, result: FixedSearchResult, searchMoveUci = ''): void {
    if (!result.lines || result.lines.length === 0) return;
    const fenKey = normalizeFenCacheKey(fen);
    const cacheKey = buildCacheKey(fen, searchMoveUci);
    const existing = this.map.get(cacheKey);
    if (
      existing &&
      (existing.depth > depth || (existing.depth === depth && existing.multiPv >= multiPv))
    ) {
      return;
    }

    const entry: CachedPositionAnalysis = {
      cacheKey,
      fenKey,
      searchMoveUci,
      depth,
      multiPv,
      bestmove: result.bestmove,
      lines: result.lines,
      updatedAt: Date.now(),
    };

    if (this.map.size >= this.maxEntries && !this.map.has(cacheKey)) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey) this.map.delete(oldestKey);
    }
    this.map.set(cacheKey, entry);

    if (typeof indexedDB !== 'undefined') {
      void putAnalysisCacheEntry(entry).catch(() => undefined);
    }
  }

  async clear(): Promise<void> {
    this.map.clear();
    this.hits = 0;
    this.misses = 0;
    if (typeof indexedDB !== 'undefined') {
      await clearAnalysisCacheDb().catch(() => undefined);
    }
  }
}

export const sharedAnalysisCache = new PositionAnalysisCache();
