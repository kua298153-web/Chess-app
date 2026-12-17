import { Chess } from 'chessops/chess';
import { INITIAL_FEN, makeFen, parseFen } from 'chessops/fen';
import { makeSanAndPlay } from 'chessops/san';
import { makeUci, parseUci } from 'chessops/util';
import type { PlayGameRecord, PlayStrengthPreset, Side } from '../types/chess.ts';

export function normalizeRepetitionKey(fen: string): string {
  // Position + turn + castling rights + ep square
  return fen.trim().split(/\s+/).slice(0, 4).join(' ');
}

export function createPlayGameRecord(
  playerColor: Side,
  strengthPreset: PlayStrengthPreset = 'max'
): PlayGameRecord {
  const startKey = normalizeRepetitionKey(INITIAL_FEN);
  return {
    id: 'current_play_game',
    playerColor,
    fen: INITIAL_FEN,
    initialFen: INITIAL_FEN,
    movesUci: [],
    movesSan: [],
    positionHistory: [startKey],
    strengthPreset,
    status: 'active',
    reason: '',
    updatedAt: Date.now(),
  };
}

export function evaluatePlayOutcome(
  pos: Chess,
  positionHistory: string[]
): { status: PlayGameRecord['status']; reason: string } {
  if (pos.isCheckmate()) {
    return {
      status: pos.turn === 'white' ? 'black_win' : 'white_win',
      reason: 'Checkmate',
    };
  }
  if (pos.isStalemate()) {
    return { status: 'draw', reason: 'Stalemate' };
  }
  if (pos.isInsufficientMaterial()) {
    return { status: 'draw', reason: 'Insufficient Material' };
  }
  if (pos.halfmoves >= 100) {
    return { status: 'draw', reason: '50-Move Rule' };
  }

  const currentKey = normalizeRepetitionKey(makeFen(pos.toSetup()));
  let repeats = 0;
  for (const key of positionHistory) {
    if (key === currentKey) repeats++;
  }
  if (repeats >= 3) {
    return { status: 'draw', reason: 'Threefold Repetition' };
  }

  return { status: 'active', reason: '' };
}

export function applyMoveToPlayRecord(
  record: PlayGameRecord,
  uci: string
): PlayGameRecord | null {
  if (record.status !== 'active') return null;

  const setup = parseFen(record.fen);
  if (setup.isErr) return null;
  const posRes = Chess.fromSetup(setup.value);
  if (posRes.isErr) return null;
  const pos = posRes.value;

  const move = parseUci(uci);
  if (!move || !pos.isLegal(move)) return null;

  const rawUci = makeUci(move);
  let normalizedUci = rawUci;
  const movingPiece = 'from' in move ? pos.board.get(move.from) : undefined;
  if (movingPiece?.role === 'king') {
    if (rawUci === 'e1h1') normalizedUci = 'e1g1';
    else if (rawUci === 'e1a1') normalizedUci = 'e1c1';
    else if (rawUci === 'e8h8') normalizedUci = 'e8g8';
    else if (rawUci === 'e8a8') normalizedUci = 'e8c8';
  }

  const san = makeSanAndPlay(pos, move);
  const nextFen = makeFen(pos.toSetup());
  const nextHistory = [
    ...(record.positionHistory ?? [normalizeRepetitionKey(record.initialFen)]),
    normalizeRepetitionKey(nextFen),
  ];
  const outcome = evaluatePlayOutcome(pos, nextHistory);

  return {
    ...record,
    fen: nextFen,
    movesUci: [...record.movesUci, normalizedUci],
    movesSan: [...record.movesSan, san],
    positionHistory: nextHistory,
    status: outcome.status,
    reason: outcome.reason,
    updatedAt: Date.now(),
  };
}

/**
 * Takes back moves back to the player's last decision point cleanly.
 * If it's currently the player's turn (both player and engine moved), pops 2 plies.
 * If it's the engine's turn (player just moved, or engine hasn't replied yet), pops 1 ply.
 */
export function undoPlayerMoveInRecord(record: PlayGameRecord): PlayGameRecord {
  if (record.movesUci.length === 0) return record;

  const setupNow = parseFen(record.fen);
  const currentTurn: Side = setupNow.isOk ? setupNow.value.turn : record.playerColor;

  let pliesToRemove = 1;
  if (currentTurn === record.playerColor && record.movesUci.length >= 2) {
    pliesToRemove = 2;
  } else if (record.status !== 'active' && currentTurn === record.playerColor && record.movesUci.length >= 2) {
    pliesToRemove = 2;
  }

  const keptUci = record.movesUci.slice(0, Math.max(0, record.movesUci.length - pliesToRemove));
  // Ensure it's the player's turn after undo unless initialFen already started with playerColor and keptUci is empty
  const startSetup = parseFen(record.initialFen);
  if (startSetup.isErr) return record;
  const posRes = Chess.fromSetup(startSetup.value);
  if (posRes.isErr) return record;

  const pos = posRes.value;
  const rebuiltSan: string[] = [];
  const rebuiltUci: string[] = [];
  const rebuiltHistory: string[] = [normalizeRepetitionKey(record.initialFen)];

  for (const uci of keptUci) {
    let m = parseUci(uci);
    if ((!m || !pos.isLegal(m)) && uci.startsWith('e')) {
      if (uci === 'e1g1') m = parseUci('e1h1');
      else if (uci === 'e1c1') m = parseUci('e1a1');
      else if (uci === 'e8g8') m = parseUci('e8h8');
      else if (uci === 'e8c8') m = parseUci('e8a8');
    }
    if (!m || !pos.isLegal(m)) break;
    const san = makeSanAndPlay(pos, m);
    rebuiltSan.push(san);
    rebuiltUci.push(uci);
    rebuiltHistory.push(normalizeRepetitionKey(makeFen(pos.toSetup())));
  }

  return {
    ...record,
    fen: makeFen(pos.toSetup()),
    movesUci: rebuiltUci,
    movesSan: rebuiltSan,
    positionHistory: rebuiltHistory,
    status: 'active',
    reason: '',
    updatedAt: Date.now(),
  };
}
