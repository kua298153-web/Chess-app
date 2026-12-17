import { Chess } from 'chessops/chess';
import { INITIAL_FEN, makeFen, parseFen } from 'chessops/fen';
import { makeSanAndPlay } from 'chessops/san';
import { parseUci } from 'chessops/util';
import type { Side } from '../types/chess.ts';

/**
 * Strongly-typed multiplayer WebSocket protocol contract informed by code100x/chess
 * with authoritative server state synchronization and explicit reconnect handling.
 */
export const MULTIPLAYER_MSG = {
  INIT_GAME: 'init_game',
  JOIN_ROOM: 'join_room',
  MOVE: 'move',
  GAME_OVER: 'game_over',
  EXIT_GAME: 'exit_game',
  GAME_ADDED: 'game_added',
  GAME_JOINED: 'game_joined',
  GAME_NOT_FOUND: 'game_not_found',
  GAME_ENDED: 'game_ended',
  GAME_ALERT: 'game_alert',
  GAME_TIME: 'game_time',
  OPPONENT_DISCONNECTED: 'opponent_disconnected',
  SYNC_STATE: 'sync_state',
} as const;

export interface MultiplayerMovePayload {
  from: string;
  to: string;
  promotion?: 'q' | 'r' | 'b' | 'n';
  san?: string;
  after?: string;
}

export type OutgoingMultiplayerMessage =
  | { type: typeof MULTIPLAYER_MSG.INIT_GAME; payload?: { roomCode?: string } }
  | { type: typeof MULTIPLAYER_MSG.JOIN_ROOM; payload: { gameId: string } }
  | {
      type: typeof MULTIPLAYER_MSG.MOVE;
      payload: { gameId: string; move: MultiplayerMovePayload };
    }
  | { type: typeof MULTIPLAYER_MSG.EXIT_GAME; payload: { gameId: string } };

export interface IncomingMultiplayerMessage {
  type: string;
  gameId?: string;
  payload?: {
    gameId?: string;
    fen?: string;
    moves?: MultiplayerMovePayload[];
    move?: MultiplayerMovePayload;
    whitePlayer?: { id: string; name?: string };
    blackPlayer?: { id: string; name?: string };
    player1TimeConsumed?: number;
    player2TimeConsumed?: number;
    result?: string;
    status?: string;
    message?: string;
  };
}

export type MultiplayerStatus =
  | 'disconnected'
  | 'connecting'
  | 'waiting_for_opponent'
  | 'in_game'
  | 'reconnecting'
  | 'ended'
  | 'error';

export interface MultiplayerRoomState {
  status: MultiplayerStatus;
  serverUrl: string;
  roomId: string | null;
  playerId: string;
  playerColor: Side | null;
  whiteName: string;
  blackName: string;
  fen: string;
  movesSan: string[];
  movesUci: string[];
  whiteTimeMs: number;
  blackTimeMs: number;
  resultText: string;
  reconnectAttempt: number;
  lastError: string | null;
}

export function createInitialMultiplayerState(playerId: string): MultiplayerRoomState {
  return {
    status: 'disconnected',
    serverUrl: '',
    roomId: null,
    playerId,
    playerColor: null,
    whiteName: 'White',
    blackName: 'Black',
    fen: INITIAL_FEN,
    movesSan: [],
    movesUci: [],
    whiteTimeMs: 0,
    blackTimeMs: 0,
    resultText: '',
    reconnectAttempt: 0,
    lastError: null,
  };
}

export function uciToMultiplayerMove(uci: string): MultiplayerMovePayload | null {
  if (!uci || uci.length < 4) return null;
  const from = uci.slice(0, 2);
  const to = uci.slice(2, 4);
  const promo = uci.length > 4 ? (uci[4] as 'q' | 'r' | 'b' | 'n') : undefined;
  return promo ? { from, to, promotion: promo } : { from, to };
}

export function validateAndApplyMultiplayerMove(
  fen: string,
  move: MultiplayerMovePayload
): { fenAfter: string; san: string; uci: string } | null {
  const setup = parseFen(fen);
  if (setup.isErr) return null;
  const posRes = Chess.fromSetup(setup.value);
  if (posRes.isErr) return null;

  const uci = `${move.from}${move.to}${move.promotion ?? ''}`;
  const parsed = parseUci(uci);
  if (!parsed || !posRes.value.isLegal(parsed)) {
    return null;
  }

  const san = makeSanAndPlay(posRes.value, parsed);
  return {
    fenAfter: makeFen(posRes.value.toSetup()),
    san,
    uci,
  };
}

export function computeReconnectDelayMs(attempt: number): number {
  const clamped = Math.max(0, Math.min(attempt, 5));
  return Math.min(16_000, 1_000 * Math.pow(2, clamped));
}

export function reduceMultiplayerServerMessage(
  state: MultiplayerRoomState,
  msg: IncomingMultiplayerMessage
): MultiplayerRoomState {
  const p = msg.payload ?? {};

  switch (msg.type) {
    case MULTIPLAYER_MSG.GAME_ADDED: {
      return {
        ...state,
        status: 'waiting_for_opponent',
        roomId: msg.gameId ?? p.gameId ?? state.roomId,
        lastError: null,
        reconnectAttempt: 0,
      };
    }

    case MULTIPLAYER_MSG.INIT_GAME:
    case MULTIPLAYER_MSG.GAME_JOINED:
    case MULTIPLAYER_MSG.SYNC_STATE: {
      const fen = p.fen || INITIAL_FEN;
      const whiteId = p.whitePlayer?.id;
      const blackId = p.blackPlayer?.id;
      const color: Side | null =
        whiteId === state.playerId ? 'white' : blackId === state.playerId ? 'black' : state.playerColor;

      const movesSan: string[] = [];
      const movesUci: string[] = [];
      let replayPos: Chess | null = null;
      const startSetup = parseFen(INITIAL_FEN);
      if (startSetup.isOk) {
        const res = Chess.fromSetup(startSetup.value);
        if (res.isOk) replayPos = res.value;
      }

      for (const mv of p.moves ?? []) {
        const uci = `${mv.from}${mv.to}${mv.promotion ?? ''}`;
        movesUci.push(uci);
        if (mv.san) {
          movesSan.push(mv.san);
        } else if (replayPos) {
          const parsed = parseUci(uci);
          if (parsed && replayPos.isLegal(parsed)) {
            movesSan.push(makeSanAndPlay(replayPos, parsed));
          } else {
            movesSan.push(uci);
          }
        }
      }

      return {
        ...state,
        status: 'in_game',
        roomId: p.gameId ?? msg.gameId ?? state.roomId,
        playerColor: color,
        whiteName: p.whitePlayer?.name || 'White',
        blackName: p.blackPlayer?.name || 'Black',
        fen,
        movesSan,
        movesUci,
        whiteTimeMs: p.player1TimeConsumed ?? state.whiteTimeMs,
        blackTimeMs: p.player2TimeConsumed ?? state.blackTimeMs,
        reconnectAttempt: 0,
        lastError: null,
      };
    }

    case MULTIPLAYER_MSG.MOVE: {
      if (!p.move) return state;
      const applied = validateAndApplyMultiplayerMove(state.fen, p.move);
      const nextFen = applied?.fenAfter ?? p.move.after ?? state.fen;
      const nextSan = applied?.san ?? p.move.san ?? `${p.move.from}${p.move.to}`;
      const nextUci = applied?.uci ?? `${p.move.from}${p.move.to}${p.move.promotion ?? ''}`;
      return {
        ...state,
        fen: nextFen,
        movesSan: [...state.movesSan, nextSan],
        movesUci: [...state.movesUci, nextUci],
        whiteTimeMs: p.player1TimeConsumed ?? state.whiteTimeMs,
        blackTimeMs: p.player2TimeConsumed ?? state.blackTimeMs,
        lastError: null,
      };
    }

    case MULTIPLAYER_MSG.GAME_TIME: {
      return {
        ...state,
        whiteTimeMs: p.player1TimeConsumed ?? state.whiteTimeMs,
        blackTimeMs: p.player2TimeConsumed ?? state.blackTimeMs,
      };
    }

    case MULTIPLAYER_MSG.OPPONENT_DISCONNECTED: {
      return {
        ...state,
        lastError: 'Opponent disconnected — awaiting reconnect or room resolution.',
      };
    }

    case MULTIPLAYER_MSG.GAME_OVER:
    case MULTIPLAYER_MSG.GAME_ENDED: {
      return {
        ...state,
        status: 'ended',
        resultText: p.result || p.status || 'Game Ended',
      };
    }

    case MULTIPLAYER_MSG.GAME_NOT_FOUND: {
      return {
        ...state,
        status: 'error',
        lastError: 'Room not found on server.',
      };
    }

    case MULTIPLAYER_MSG.GAME_ALERT: {
      return {
        ...state,
        lastError: p.message || 'Server alert',
      };
    }

    default:
      return state;
  }
}
