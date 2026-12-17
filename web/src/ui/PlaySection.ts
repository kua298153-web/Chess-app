import { Chess } from 'chessops/chess';
import { INITIAL_FEN, makeFen, parseFen } from 'chessops/fen';
import { makeSanAndPlay } from 'chessops/san';
import { parseUci } from 'chessops/util';
import type { EngineManager } from '../engine/EngineManager.ts';
import { importPgnText } from '../analysis/pgnService.ts';
import { loadPlayStateFromDb, savePlayStateToDb } from '../storage/db.ts';
import type { EngineTelemetry, PlayGameRecord, Side, StoredGame } from '../types/chess.ts';
import { BoardView, type BoardMoveEvent } from './BoardView.ts';

const PLAY_THINKING_BUDGET_MS = 1200;

function formatPlayPgn(record: PlayGameRecord): string {
  const whiteName = record.playerColor === 'white' ? 'You' : 'Stockfish 19 (Skill 20)';
  const blackName = record.playerColor === 'black' ? 'You' : 'Stockfish 19 (Skill 20)';
  const result =
    record.status === 'white_win'
      ? '1-0'
      : record.status === 'black_win'
        ? '0-1'
        : record.status === 'draw'
          ? '1/2-1/2'
          : '*';

  const tokens: string[] = [];
  for (let i = 0; i < record.movesSan.length; i++) {
    if (i % 2 === 0) tokens.push(`${Math.floor(i / 2) + 1}.`);
    tokens.push(record.movesSan[i]);
  }
  tokens.push(result);

  return `[Event "Ashlok Chess — Play Engine"]
[Date "${new Date(record.updatedAt).toISOString().slice(0, 10)}"]
[White "${whiteName}"]
[Black "${blackName}"]
[Result "${result}"]

${tokens.join(' ')}`;
}

export class PlaySection {
  private root: HTMLElement;
  private engine: EngineManager;
  private onSendToAnalysis: (game: StoredGame) => void;
  private board!: BoardView;

  private gameState: PlayGameRecord = {
    id: 'current_play_game',
    playerColor: 'white',
    fen: INITIAL_FEN,
    initialFen: INITIAL_FEN,
    movesUci: [],
    movesSan: [],
    status: 'active',
    reason: '',
    updatedAt: Date.now(),
  };

  private engineThinking = false;
  private thinkingAbort: AbortController | null = null;

  private statusBannerEl!: HTMLElement;
  private telemetryEl!: HTMLElement;
  private movesListEl!: HTMLElement;
  private playWhiteBtn!: HTMLButtonElement;
  private playBlackBtn!: HTMLButtonElement;

  constructor(
    root: HTMLElement,
    engine: EngineManager,
    onSendToAnalysis: (game: StoredGame) => void
  ) {
    this.root = root;
    this.engine = engine;
    this.onSendToAnalysis = onSendToAnalysis;
    this.renderShell();
    this.syncUi();
    void this.restoreState();
  }

  private renderShell(): void {
    this.root.innerHTML = `
      <div class="play-layout">
        <div class="board-column">
          <div class="play-opponent-bar">
            <div class="opponent-identity">
              <span class="sf-badge">SF19</span>
              <div>
                <div class="opponent-name">Stockfish 19 · Full Strength</div>
                <div class="opponent-spec">Skill Level 20 · LimitStrength Off · ${PLAY_THINKING_BUDGET_MS}ms budget</div>
              </div>
            </div>
            <div class="play-telemetry" id="play-telemetry">Ready</div>
          </div>

          <div class="board-stage play-stage">
            <div class="board-frame" id="play-board-container"></div>
          </div>

          <div class="play-status-banner" id="play-status-banner">Your move (White)</div>

          <div class="board-controls">
            <button type="button" class="ctrl-btn" id="play-as-white">Play White</button>
            <button type="button" class="ctrl-btn" id="play-as-black">Play Black</button>
            <button type="button" class="ctrl-btn" id="play-flip">Flip</button>
            <button type="button" class="ctrl-btn" id="play-resign">Resign</button>
            <button type="button" class="ctrl-btn gold" id="play-send-analysis">Analyze</button>
          </div>
        </div>

        <div class="inspector-column">
          <div class="play-info-card">
            <div class="section-label">Engine Configuration (Fixed)</div>
            <p class="fixed-spec-note">
              Identical Stockfish 19 WASM core used in Game Analysis. Skill Level 20, strength limiting disabled, fixed thinking budget (${PLAY_THINKING_BUDGET_MS} ms/move).
            </p>
          </div>
          <div class="moves-tree-card">
            <div class="section-label">Game Notation</div>
            <div class="play-moves-list" id="play-moves-list"></div>
          </div>
        </div>
      </div>
    `;

    const boardHost = this.root.querySelector<HTMLElement>('#play-board-container')!;
    this.board = new BoardView(boardHost, (ev) => void this.handlePlayerMove(ev));

    this.statusBannerEl = this.root.querySelector('#play-status-banner')!;
    this.telemetryEl = this.root.querySelector('#play-telemetry')!;
    this.movesListEl = this.root.querySelector('#play-moves-list')!;
    this.playWhiteBtn = this.root.querySelector('#play-as-white')!;
    this.playBlackBtn = this.root.querySelector('#play-as-black')!;

    this.playWhiteBtn.addEventListener('click', () => void this.startNewGame('white'));
    this.playBlackBtn.addEventListener('click', () => void this.startNewGame('black'));
    this.root.querySelector('#play-flip')?.addEventListener('click', () => this.board.flip());
    this.root.querySelector('#play-resign')?.addEventListener('click', () => void this.resignGame());
    this.root.querySelector('#play-send-analysis')?.addEventListener('click', () => {
      const pgn = formatPlayPgn(this.gameState);
      const games = importPgnText(pgn);
      if (games[0]) {
        this.onSendToAnalysis(games[0]);
      }
    });

    this.engine.subscribe((t) => this.onTelemetry(t));
  }

  private async restoreState(): Promise<void> {
    try {
      const saved = await loadPlayStateFromDb();
      if (saved) {
        this.gameState = saved;
        this.syncUi();
      }
    } catch (err) {
      console.warn('[PlaySection] IndexedDB unavailable, using in-memory play state:', err);
    }
    this.maybeTriggerEngineTurn();
  }

  onSectionActivated(): void {
    this.board.redraw();
    this.maybeTriggerEngineTurn();
  }

  async onSectionDeactivated(): Promise<void> {
    if (this.thinkingAbort) {
      this.thinkingAbort.abort();
      this.thinkingAbort = null;
      this.engineThinking = false;
      await this.engine.stopActiveSearch();
    }
  }

  private async startNewGame(playerColor: Side): Promise<void> {
    if (this.thinkingAbort) {
      this.thinkingAbort.abort();
      this.thinkingAbort = null;
      this.engineThinking = false;
    }
    try {
      await this.engine.newGame();
    } catch (err) {
      this.telemetryEl.textContent = err instanceof Error ? err.message : 'Engine unavailable';
    }

    this.gameState = {
      id: 'current_play_game',
      playerColor,
      fen: INITIAL_FEN,
      initialFen: INITIAL_FEN,
      movesUci: [],
      movesSan: [],
      status: 'active',
      reason: '',
      updatedAt: Date.now(),
    };
    await savePlayStateToDb(this.gameState);
    this.syncUi();
    this.maybeTriggerEngineTurn();
  }

  private async resignGame(): Promise<void> {
    if (this.gameState.status !== 'active') return;
    if (this.thinkingAbort) {
      this.thinkingAbort.abort();
      this.thinkingAbort = null;
      this.engineThinking = false;
      await this.engine.stopActiveSearch();
    }
    this.gameState.status =
      this.gameState.playerColor === 'white' ? 'black_win' : 'white_win';
    this.gameState.reason = 'Resignation';
    this.gameState.updatedAt = Date.now();
    await savePlayStateToDb(this.gameState);
    this.syncUi();
  }

  private evaluateOutcome(pos: Chess): void {
    if (pos.isCheckmate()) {
      this.gameState.status = pos.turn === 'white' ? 'black_win' : 'white_win';
      this.gameState.reason = 'Checkmate';
    } else if (pos.isStalemate()) {
      this.gameState.status = 'draw';
      this.gameState.reason = 'Stalemate';
    } else if (pos.isInsufficientMaterial()) {
      this.gameState.status = 'draw';
      this.gameState.reason = 'Insufficient Material';
    } else if (pos.halfmoves >= 100) {
      this.gameState.status = 'draw';
      this.gameState.reason = '50-Move Rule';
    }
  }

  private async handlePlayerMove(ev: BoardMoveEvent): Promise<void> {
    if (this.gameState.status !== 'active' || this.engineThinking) return;

    this.gameState.fen = ev.fenAfter;
    this.gameState.movesUci.push(ev.uci);
    this.gameState.movesSan.push(ev.san);
    this.gameState.updatedAt = Date.now();

    const setup = parseFen(this.gameState.fen);
    if (setup.isOk) {
      const posRes = Chess.fromSetup(setup.value);
      if (posRes.isOk) {
        this.evaluateOutcome(posRes.value);
      }
    }

    await savePlayStateToDb(this.gameState);
    this.syncUi();
    this.maybeTriggerEngineTurn();
  }

  private maybeTriggerEngineTurn(): void {
    if (this.gameState.status !== 'active' || this.engineThinking) return;
    const setup = parseFen(this.gameState.fen);
    if (setup.isErr) return;
    if (setup.value.turn === this.gameState.playerColor) return;

    void this.runEngineTurn();
  }

  private async runEngineTurn(): Promise<void> {
    this.engineThinking = true;
    this.thinkingAbort = new AbortController();
    this.syncUi();

    try {
      const res = await this.engine.requestEngineMove(
        this.gameState.fen,
        PLAY_THINKING_BUDGET_MS,
        this.thinkingAbort.signal
      );

      if (!res.bestmove || res.bestmove === '(none)') {
        return;
      }

      const setup = parseFen(this.gameState.fen);
      if (setup.isErr) return;
      const posRes = Chess.fromSetup(setup.value);
      if (posRes.isErr) return;
      const pos = posRes.value;

      const move = parseUci(res.bestmove);
      if (!move || !pos.isLegal(move)) return;

      const san = makeSanAndPlay(pos, move);
      this.gameState.fen = makeFen(pos.toSetup());
      this.gameState.movesUci.push(res.bestmove);
      this.gameState.movesSan.push(san);
      this.gameState.updatedAt = Date.now();
      this.evaluateOutcome(pos);

      await savePlayStateToDb(this.gameState);
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        this.telemetryEl.textContent = err instanceof Error ? err.message : 'Engine error';
      }
    } finally {
      this.engineThinking = false;
      this.thinkingAbort = null;
      this.syncUi();
    }
  }

  private onTelemetry(t: EngineTelemetry): void {
    if (this.engineThinking) {
      this.telemetryEl.textContent = `Thinking · d${t.depth}`;
    } else if (t.status === 'ready') {
      this.telemetryEl.textContent = t.depth > 0 ? `d${t.depth} · ${t.nps} nps` : 'Ready';
    }
  }

  private syncUi(): void {
    const lastMove = this.gameState.movesUci[this.gameState.movesUci.length - 1];
    const interactiveColor =
      this.gameState.status === 'active' && !this.engineThinking
        ? this.gameState.playerColor
        : 'none';

    this.board.setPosition({
      fen: this.gameState.fen,
      lastMoveUci: lastMove,
      orientation: this.gameState.playerColor,
      interactiveColor,
    });

    this.playWhiteBtn.classList.toggle('gold', this.gameState.playerColor === 'white');
    this.playBlackBtn.classList.toggle('gold', this.gameState.playerColor === 'black');

    if (this.gameState.status !== 'active') {
      const winner =
        this.gameState.status === 'white_win'
          ? 'White wins'
          : this.gameState.status === 'black_win'
            ? 'Black wins'
            : 'Draw';
      this.statusBannerEl.textContent = `${winner} — ${this.gameState.reason}`;
      this.statusBannerEl.className = 'play-status-banner finished';
    } else if (this.engineThinking) {
      this.statusBannerEl.textContent = 'Stockfish 19 is thinking…';
      this.statusBannerEl.className = 'play-status-banner thinking';
    } else {
      this.statusBannerEl.textContent = `Your move (${
        this.gameState.playerColor === 'white' ? 'White' : 'Black'
      })`;
      this.statusBannerEl.className = 'play-status-banner';
    }

    if (this.gameState.movesSan.length === 0) {
      this.movesListEl.innerHTML =
        '<div class="empty-hint">Make a move on the board to play against Stockfish 19.</div>';
    } else {
      const pairs: string[] = [];
      for (let i = 0; i < this.gameState.movesSan.length; i += 2) {
        const num = Math.floor(i / 2) + 1;
        const w = this.gameState.movesSan[i];
        const b = this.gameState.movesSan[i + 1] ?? '';
        pairs.push(
          `<div class="play-move-pair"><span class="mv-num">${num}.</span><span>${w}</span><span>${b}</span></div>`
        );
      }
      this.movesListEl.innerHTML = pairs.join('');
    }
  }
}
