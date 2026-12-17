import { Chess } from 'chessops/chess';
import { parseFen } from 'chessops/fen';
import {
  computeReconnectDelayMs,
  createInitialMultiplayerState,
  type IncomingMultiplayerMessage,
  MULTIPLAYER_MSG,
  type MultiplayerRoomState,
  type OutgoingMultiplayerMessage,
  reduceMultiplayerServerMessage,
  uciToMultiplayerMove,
  validateAndApplyMultiplayerMove,
} from './protocol.ts';

type StateListener = (state: MultiplayerRoomState) => void;

/**
 * Decoupled online multiplayer WebSocket client.
 * Never touches offline Stockfish analysis or offline Play Engine storage.
 */
export class MultiplayerClient {
  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<StateListener>();
  private state: MultiplayerRoomState;
  private manualDisconnect = false;

  constructor(playerId = `ashlok-${Math.random().toString(36).slice(2, 9)}`) {
    this.state = createInitialMultiplayerState(playerId);
  }

  getState(): MultiplayerRoomState {
    return this.state;
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setState(patch: Partial<MultiplayerRoomState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l(this.state);
  }

  connect(serverUrl: string, joinRoomId?: string): void {
    const cleanUrl = serverUrl.trim();
    if (!cleanUrl || (!cleanUrl.startsWith('ws://') && !cleanUrl.startsWith('wss://'))) {
      this.setState({
        status: 'error',
        lastError: 'Enter a valid WebSocket server URL (wss://... or ws://...).',
      });
      return;
    }

    if (typeof WebSocket === 'undefined') {
      this.setState({
        status: 'error',
        lastError: 'WebSocket is unavailable in this environment.',
      });
      return;
    }

    this.disconnect(false);
    this.manualDisconnect = false;

    const targetRoomId = joinRoomId?.trim() || null;
    this.setState({
      status: 'connecting',
      serverUrl: cleanUrl,
      roomId: targetRoomId ?? this.state.roomId,
      lastError: null,
    });

    this.openSocket(cleanUrl, targetRoomId);
  }

  private openSocket(serverUrl: string, joinRoomId: string | null): void {
    try {
      const ws = new WebSocket(serverUrl);
      this.socket = ws;

      ws.onopen = () => {
        if (this.socket !== ws) return;
        const resumeId = joinRoomId ?? this.state.roomId;
        if (resumeId) {
          this.sendRaw({ type: MULTIPLAYER_MSG.JOIN_ROOM, payload: { gameId: resumeId } });
        } else {
          this.sendRaw({ type: MULTIPLAYER_MSG.INIT_GAME });
        }
      };

      ws.onmessage = (event: MessageEvent) => {
        try {
          const parsed = JSON.parse(String(event.data)) as IncomingMultiplayerMessage;
          this.state = reduceMultiplayerServerMessage(this.state, parsed);
          for (const l of this.listeners) l(this.state);
        } catch {
          // Ignore non-JSON frames safely
        }
      };

      ws.onerror = () => {
        if (this.socket !== ws) return;
        this.setState({
          lastError: 'Multiplayer socket connection error.',
        });
      };

      ws.onclose = () => {
        if (this.socket !== ws) return;
        this.socket = null;
        if (this.manualDisconnect || this.state.status === 'ended') {
          return;
        }
        const attempt = this.state.reconnectAttempt + 1;
        if (attempt <= 5 && this.state.serverUrl) {
          const delay = computeReconnectDelayMs(attempt - 1);
          this.setState({
            status: 'reconnecting',
            reconnectAttempt: attempt,
            lastError: `Disconnected. Reconnecting in ${Math.round(delay / 1000)}s…`,
          });
          this.reconnectTimer = setTimeout(() => {
            this.openSocket(this.state.serverUrl, this.state.roomId);
          }, delay);
        } else {
          this.setState({
            status: 'disconnected',
            lastError: 'Unable to reach multiplayer server.',
          });
        }
      };
    } catch (err) {
      this.setState({
        status: 'error',
        lastError: err instanceof Error ? err.message : 'Failed to open WebSocket.',
      });
    }
  }

  sendMove(uci: string): boolean {
    if (this.state.status !== 'in_game' || !this.state.roomId) return false;
    const setup = parseFen(this.state.fen);
    if (setup.isErr) return false;
    const pos = Chess.fromSetup(setup.value);
    if (pos.isErr) return false;

    if (this.state.playerColor && pos.value.turn !== this.state.playerColor) {
      return false;
    }

    const payloadMove = uciToMultiplayerMove(uci);
    if (!payloadMove) return false;
    const verified = validateAndApplyMultiplayerMove(this.state.fen, payloadMove);
    if (!verified) return false;

    return this.sendRaw({
      type: MULTIPLAYER_MSG.MOVE,
      payload: {
        gameId: this.state.roomId,
        move: payloadMove,
      },
    });
  }

  exitRoom(): void {
    if (this.state.roomId) {
      this.sendRaw({
        type: MULTIPLAYER_MSG.EXIT_GAME,
        payload: { gameId: this.state.roomId },
      });
    }
    this.disconnect(true);
  }

  disconnect(clearState = true): void {
    this.manualDisconnect = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      try {
        this.socket.close();
      } catch {
        // noop
      }
      this.socket = null;
    }
    if (clearState) {
      this.setState({
        ...createInitialMultiplayerState(this.state.playerId),
        serverUrl: this.state.serverUrl,
      });
    }
  }

  private sendRaw(msg: OutgoingMultiplayerMessage): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.socket.send(JSON.stringify(msg));
    return true;
  }
}
