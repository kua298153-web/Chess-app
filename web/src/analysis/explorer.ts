import type {
  BookMoveCandidate,
  ExplorerLookupResult,
  MoveNode,
  OpeningInfo,
} from '../types/chess.ts';
import { detectOpeningByFen, detectOpeningForPath, getLocalBookMoves } from './openings.ts';

interface LichessExplorerMove {
  uci: string;
  san: string;
  white: number;
  draws: number;
  black: number;
}

interface LichessExplorerResponse {
  white?: number;
  draws?: number;
  black?: number;
  opening?: { eco?: string; name?: string } | null;
  moves?: LichessExplorerMove[];
}

export function lookupLocalExplorer(params: {
  initialFen: string;
  currentFen: string;
  pathNodes: MoveNode[];
  offlineFallback?: boolean;
  note?: string;
}): ExplorerLookupResult {
  const { initialFen, currentFen, pathNodes, offlineFallback = false, note } = params;
  const opening =
    detectOpeningForPath(initialFen, pathNodes) ?? detectOpeningByFen(currentFen);

  const localEdges = getLocalBookMoves(currentFen);
  const candidates: BookMoveCandidate[] = localEdges.map((edge) => ({
    uci: edge.uci,
    san: edge.san,
    whiteWins: edge.weight,
    draws: 0,
    blackWins: 0,
    totalGames: edge.weight,
    source: 'local',
    openingLabel: edge.openingLabel,
  }));

  const totalGames = candidates.reduce((acc, c) => acc + c.totalGames, 0);

  return {
    source: 'local',
    opening,
    candidates,
    totalGames,
    offlineFallback,
    note:
      note ??
      (candidates.length > 0
        ? 'Offline ECO opening book continuations'
        : 'Out of local ECO book (enable Online Explorer or check Stockfish lines)'),
  };
}

export async function lookupOpeningExplorer(params: {
  initialFen: string;
  currentFen: string;
  pathNodes: MoveNode[];
  useOnline: boolean;
  db?: 'masters' | 'lichess';
  signal?: AbortSignal;
}): Promise<ExplorerLookupResult> {
  const { initialFen, currentFen, pathNodes, useOnline, db = 'masters', signal } = params;

  if (!useOnline) {
    return lookupLocalExplorer({ initialFen, currentFen, pathNodes, offlineFallback: false });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  const relayAbort = () => controller.abort();
  signal?.addEventListener('abort', relayAbort, { once: true });

  try {
    const url = `https://explorer.lichess.ovh/${db}?fen=${encodeURIComponent(currentFen)}&moves=12`;
    const resp = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });

    if (resp.status === 204 || resp.status === 404) {
      return lookupLocalExplorer({
        initialFen,
        currentFen,
        pathNodes,
        offlineFallback: true,
        note: `No games in online ${db} database; showing local ECO book.`,
      });
    }

    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }

    const data = (await resp.json()) as LichessExplorerResponse;
    const onlineOpening: OpeningInfo | null = data.opening?.name
      ? {
          eco: data.opening.eco ?? '—',
          name: data.opening.name,
          matchedPly: pathNodes.length,
        }
      : detectOpeningForPath(initialFen, pathNodes) ?? detectOpeningByFen(currentFen);

    const candidates: BookMoveCandidate[] = (data.moves ?? []).map((m) => ({
      uci: m.uci,
      san: m.san,
      whiteWins: m.white,
      draws: m.draws,
      blackWins: m.black,
      totalGames: m.white + m.draws + m.black,
      source: 'lichess',
    }));

    const totalGames = (data.white ?? 0) + (data.draws ?? 0) + (data.black ?? 0);

    return {
      source: 'lichess',
      opening: onlineOpening,
      candidates,
      totalGames,
      offlineFallback: false,
      note:
        db === 'masters'
          ? 'Online Lichess Masters Database'
          : 'Online Lichess Player Database',
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError' && signal?.aborted) {
      throw err;
    }
    return lookupLocalExplorer({
      initialFen,
      currentFen,
      pathNodes,
      offlineFallback: true,
      note: 'Offline or database unavailable — using local ECO opening book.',
    });
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', relayAbort);
  }
}
