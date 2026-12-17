import type { StoredGame } from '../types/chess.ts';
import { importPgnText } from './pgnService.ts';

export interface OnlineGameSummary {
  id: string;
  source: 'lichess' | 'chess.com';
  white: string;
  black: string;
  whiteRating?: number;
  blackRating?: number;
  result: string;
  timeClass?: string;
  date: string;
  pgn: string;
}

export function extractLichessGameId(input: string): string | null {
  const trimmed = input.trim();
  const urlMatch = trimmed.match(/lichess\.org\/([A-Za-z0-9]{8})(?:\/|$|\?|#)/i);
  if (urlMatch) return urlMatch[1];
  if (/^[A-Za-z0-9]{8}$/.test(trimmed)) return trimmed;
  return null;
}

export async function fetchLichessGames(
  usernameOrGameInput: string,
  maxGames = 10
): Promise<OnlineGameSummary[]> {
  const clean = usernameOrGameInput.trim();
  if (!clean) throw new Error('Enter a Lichess username or game URL.');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    const gameId = extractLichessGameId(clean);
    if (gameId && !clean.includes('@')) {
      const resp = await fetch(
        `https://lichess.org/game/export/${encodeURIComponent(gameId)}?moves=true&pgnInJson=false`,
        { signal: controller.signal }
      );
      if (!resp.ok) {
        throw new Error(`Lichess returned HTTP ${resp.status}`);
      }
      const pgnText = await resp.text();
      const parsed = importPgnText(pgnText);
      if (!parsed[0]) throw new Error('No playable game found in Lichess export.');
      return [
        {
          id: gameId,
          source: 'lichess',
          white: parsed[0].white,
          black: parsed[0].black,
          result: parsed[0].result,
          date: parsed[0].date,
          pgn: pgnText,
        },
      ];
    }

    const resp = await fetch(
      `https://lichess.org/api/games/user/${encodeURIComponent(clean)}?max=${maxGames}&pgnInJson=true&moves=true`,
      {
        headers: { Accept: 'application/x-ndjson' },
        signal: controller.signal,
      }
    );

    if (!resp.ok) {
      throw new Error(
        resp.status === 404
          ? `Lichess player "${clean}" not found.`
          : `Lichess API error (HTTP ${resp.status})`
      );
    }

    const text = await resp.text();
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const out: OnlineGameSummary[] = [];
    for (const line of lines) {
      const g = JSON.parse(line) as {
        id: string;
        speed?: string;
        createdAt?: number;
        winner?: 'white' | 'black';
        status?: string;
        pgn?: string;
        players?: {
          white?: { user?: { name?: string }; rating?: number };
          black?: { user?: { name?: string }; rating?: number };
        };
      };
      if (!g.pgn) continue;
      const result =
        g.winner === 'white'
          ? '1-0'
          : g.winner === 'black'
            ? '0-1'
            : g.status === 'draw' || g.status === 'stalemate'
              ? '1/2-1/2'
              : '*';
      out.push({
        id: g.id,
        source: 'lichess',
        white: g.players?.white?.user?.name ?? 'Anonymous',
        black: g.players?.black?.user?.name ?? 'Anonymous',
        whiteRating: g.players?.white?.rating,
        blackRating: g.players?.black?.rating,
        result,
        timeClass: g.speed,
        date: g.createdAt
          ? new Date(g.createdAt).toISOString().slice(0, 10)
          : new Date().toISOString().slice(0, 10),
        pgn: g.pgn,
      });
    }

    if (out.length === 0) {
      throw new Error(`No public games found for Lichess user "${clean}".`);
    }
    return out;
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchChessComGames(
  username: string,
  maxGames = 15
): Promise<OnlineGameSummary[]> {
  const clean = username.trim().toLowerCase();
  if (!clean) throw new Error('Enter a Chess.com username.');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 9000);

  try {
    const archivesResp = await fetch(
      `https://api.chess.com/pub/player/${encodeURIComponent(clean)}/games/archives`,
      { signal: controller.signal }
    );
    if (!archivesResp.ok) {
      throw new Error(
        archivesResp.status === 404
          ? `Chess.com player "${clean}" not found.`
          : `Chess.com API error (HTTP ${archivesResp.status})`
      );
    }
    const archivesData = (await archivesResp.json()) as { archives?: string[] };
    const archives = archivesData.archives ?? [];
    if (archives.length === 0) {
      throw new Error(`No monthly game archives found for "${clean}".`);
    }

    const latestUrl = archives[archives.length - 1];
    const gamesResp = await fetch(latestUrl, { signal: controller.signal });
    if (!gamesResp.ok) {
      throw new Error(`Chess.com archive error (HTTP ${gamesResp.status})`);
    }
    const gamesData = (await gamesResp.json()) as {
      games?: Array<{
        url?: string;
        pgn?: string;
        time_class?: string;
        end_time?: number;
        white?: { username?: string; rating?: number; result?: string };
        black?: { username?: string; rating?: number; result?: string };
      }>;
    };

    const items = (gamesData.games ?? []).filter((g) => Boolean(g.pgn));
    const recent = items.slice(-maxGames).reverse();

    if (recent.length === 0) {
      throw new Error(`No PGN games in latest monthly archive for "${clean}".`);
    }

    return recent.map((g, idx) => {
      const wRes = g.white?.result;
      const bRes = g.black?.result;
      const result = wRes === 'win' ? '1-0' : bRes === 'win' ? '0-1' : '1/2-1/2';
      return {
        id: g.url || `chesscom-${idx}`,
        source: 'chess.com',
        white: g.white?.username ?? 'White',
        black: g.black?.username ?? 'Black',
        whiteRating: g.white?.rating,
        blackRating: g.black?.rating,
        result,
        timeClass: g.time_class,
        date: g.end_time
          ? new Date(g.end_time * 1000).toISOString().slice(0, 10)
          : new Date().toISOString().slice(0, 10),
        pgn: g.pgn!,
      };
    });
  } finally {
    clearTimeout(timeout);
  }
}

export function convertOnlineGameToStoredGame(summary: OnlineGameSummary): StoredGame {
  const games = importPgnText(summary.pgn);
  if (!games[0]) {
    throw new Error('Failed to parse PGN from online game.');
  }
  const g = games[0];
  return {
    ...g,
    white: summary.whiteRating ? `${summary.white} (${summary.whiteRating})` : summary.white,
    black: summary.blackRating ? `${summary.black} (${summary.blackRating})` : summary.black,
    event: summary.source === 'lichess' ? 'Lichess Import' : 'Chess.com Import',
    date: summary.date,
  };
}
