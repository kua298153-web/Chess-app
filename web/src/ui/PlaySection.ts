import { Chess } from 'chessops/chess';
import { INITIAL_FEN, parseFen } from 'chessops/fen';
import { makeSan } from 'chessops/san';
import { parseUci } from 'chessops/util';
import type { EngineManager } from '../engine/EngineManager.ts';
import { evalToWhiteBarPercent, formatEvalShort } from '../engine/uciParser.ts';
import { renderCapturedStripHtml } from '../analysis/material.ts';
import { importPgnText } from '../analysis/pgnService.ts';
import {
  applyMoveToPlayRecord,
  createPlayGameRecord,
  normalizeRepetitionKey,
  undoPlayerMoveInRecord,
} from '../analysis/playRules.ts';
import { loadPlayStateFromDb, savePlayStateToDb } from '../storage/db.ts';
import {
  PLAY_STRENGTH_PRESETS,
  preferencesStore,
} from '../storage/preferences.ts';
import { MultiplayerClient } from '../multiplayer/MultiplayerClient.ts';
import type { MultiplayerRoomState } from '../multiplayer/protocol.ts';
import type {
  EngineEval,
  EngineTelemetry,
  PlayGameRecord,
  PlayStrengthPreset,
  Side,
  StoredGame,
} from '../types/chess.ts';
import { BoardView, type BoardArrow, type BoardMoveEvent } from './BoardView.ts';

function formatPlayPgn(record: PlayGameRecord): string {
  const preset = PLAY_STRENGTH_PRESETS[record.strengthPreset] ?? PLAY_STRENGTH_PRESETS.max;
  const sfLabel =
    preset.id === 'max'
      ? 'Stockfish 19 (Skill 20)'
      : `Stockfish 19 (${preset.shortLabel})`;
  const whiteName = record.playerColor === 'white' ? 'You' : sfLabel;
  const blackName = record.playerColor === 'black' ? 'You' : sfLabel;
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

function uciToSan(fen: string, uci: string): string {
  const setup = parseFen(fen);
  if (setup.isErr) return uci;
  const pos = Chess.fromSetup(setup.value);
  if (pos.isErr) return uci;
  const m = parseUci(uci);
  if (!m || !pos.value.isLegal(m)) return uci;
  return makeSan(pos.value, m);
}

export class PlaySection {
  private root: HTMLElement;
  private engine: EngineManager;
  private onSendToAnalysis: (game: StoredGame) => void;
  private board!: BoardView;

  private gameState: PlayGameRecord = createPlayGameRecord(
    'white',
    preferencesStore.get().playStrength
  );

  private boardFlipped = false;
  private showLiveEval = true;
  private liveEval: EngineEval = { type: 'cp', value: 0 };
  private hintArrow: BoardArrow | null = null;
  private hintBannerText = '';

  private engineThinking = false;
  private hintLoading = false;
  private thinkingAbort: AbortController | null = null;
  private multiplayer = new MultiplayerClient();
  private mpState: MultiplayerRoomState = this.multiplayer.getState();

  private evalBarEl!: HTMLElement;
  private evalFillEl!: HTMLElement;
  private evalScoreEl!: HTMLElement;
  private topStripEl!: HTMLElement;
  private bottomStripEl!: HTMLElement;
  private statusBannerEl!: HTMLElement;
  private telemetryEl!: HTMLElement;
  private specLabelEl!: HTMLElement;
  private movesListEl!: HTMLElement;
  private playWhiteBtn!: HTMLButtonElement;
  private playBlackBtn!: HTMLButtonElement;
  private undoBtn!: HTMLButtonElement;
  private hintBtn!: HTMLButtonElement;
  private resignBtn!: HTMLButtonElement;
  private strengthSelectEl!: HTMLSelectElement;
  private evalToggleEl!: HTMLInputElement;
  private mpStatusEl!: HTMLElement;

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
    const presetOptions = Object.values(PLAY_STRENGTH_PRESETS)
      .map(
        (p) =>
          `<option value="${p.id}" ${
            p.id === this.gameState.strengthPreset ? 'selected' : ''
          }>${p.label}</option>`
      )
      .join('');

    this.root.innerHTML = `
      <div class="play-layout">
        <div class="board-column">
          <div class="play-opponent-bar">
            <div class="opponent-identity">
              <span class="sf-badge">SF19</span>
              <div>
                <div class="opponent-name">Stockfish 19 Engine</div>
                <div class="opponent-spec" id="play-engine-spec"></div>
              </div>
            </div>
            <div class="play-telemetry" id="play-telemetry">Ready</div>
          </div>

          <div class="player-strip top" id="play-top-strip"></div>

          <div class="board-stage play-stage">
            <div class="eval-bar" id="play-eval-bar" aria-label="Live game evaluation bar">
              <div class="eval-bar-white" id="play-eval-fill" style="height: 50%"></div>
              <span class="eval-bar-score" id="play-eval-score">0.00</span>
            </div>
            <div class="board-frame" id="play-board-container"></div>
          </div>

          <div class="player-strip bottom" id="play-bottom-strip"></div>

          <div class="play-status-banner" id="play-status-banner">Your move (White)</div>

          <div class="play-controls-grid">
            <button type="button" class="ctrl-btn" id="play-as-white">Play White</button>
            <button type="button" class="ctrl-btn" id="play-as-black">Play Black</button>
            <button type="button" class="ctrl-btn" id="play-undo">Undo</button>
            <button type="button" class="ctrl-btn" id="play-hint">Hint</button>
            <button type="button" class="ctrl-btn" id="play-flip">Flip</button>
            <button type="button" class="ctrl-btn" id="play-restart">Restart</button>
            <button type="button" class="ctrl-btn" id="play-resign">Resign</button>
            <button type="button" class="ctrl-btn gold" id="play-send-analysis">Analyze</button>
          </div>
        </div>

        <div class="inspector-column">
          <div class="play-info-card">
            <div class="section-label">Stockfish 19 Strength &amp; Display</div>
            <div class="play-settings-row">
              <label class="play-field-label" for="play-strength-select">Engine Strength</label>
              <select id="play-strength-select" class="ashlok-select">
                ${presetOptions}
              </select>
            </div>
            <label class="play-toggle-row">
              <input type="checkbox" id="play-eval-toggle" checked />
              <span>Show live evaluation bar beside board</span>
            </label>
            <p class="fixed-spec-note" style="margin-top: 6px;">
              Powered by bundled offline Stockfish 19.0.2 WASM. Defaults to Full Strength (Skill Level 20, LimitStrength Off).
            </p>
          </div>
          <div class="moves-tree-card">
            <div class="section-label">Game Notation</div>
            <div class="play-moves-list" id="play-moves-list"></div>
          </div>

          <details class="play-info-card mp-details-card">
            <summary class="section-label" style="cursor: pointer;">Online Multiplayer Room (Optional WebSocket)</summary>
            <div class="mp-card-body">
              <div class="mp-status-line" id="mp-status-line">Offline mode · Local Stockfish active</div>
              <div class="mp-input-grid">
                <input type="url" id="mp-server-url" class="ashlok-input" placeholder="wss://your-chess-server.example/ws" />
                <input type="text" id="mp-room-id" class="ashlok-input" placeholder="Room ID (optional)" />
              </div>
              <div class="pgn-actions-row">
                <button type="button" class="pill-btn accent" id="mp-connect-btn">Connect / Match</button>
                <button type="button" class="pill-btn ghost" id="mp-disconnect-btn">Leave</button>
              </div>
            </div>
          </details>
        </div>
      </div>
    `;

    const boardHost = this.root.querySelector<HTMLElement>('#play-board-container')!;
    this.board = new BoardView(boardHost, (ev) => void this.handlePlayerMove(ev));

    this.evalBarEl = this.root.querySelector('#play-eval-bar')!;
    this.evalFillEl = this.root.querySelector('#play-eval-fill')!;
    this.evalScoreEl = this.root.querySelector('#play-eval-score')!;
    this.topStripEl = this.root.querySelector('#play-top-strip')!;
    this.bottomStripEl = this.root.querySelector('#play-bottom-strip')!;
    this.statusBannerEl = this.root.querySelector('#play-status-banner')!;
    this.telemetryEl = this.root.querySelector('#play-telemetry')!;
    this.specLabelEl = this.root.querySelector('#play-engine-spec')!;
    this.movesListEl = this.root.querySelector('#play-moves-list')!;
    this.playWhiteBtn = this.root.querySelector('#play-as-white')!;
    this.playBlackBtn = this.root.querySelector('#play-as-black')!;
    this.undoBtn = this.root.querySelector('#play-undo')!;
    this.hintBtn = this.root.querySelector('#play-hint')!;
    this.resignBtn = this.root.querySelector('#play-resign')!;
    this.strengthSelectEl = this.root.querySelector('#play-strength-select')!;
    this.evalToggleEl = this.root.querySelector('#play-eval-toggle')!;
    this.mpStatusEl = this.root.querySelector('#mp-status-line')!;

    this.root.querySelector('#mp-connect-btn')?.addEventListener('click', () => {
      const url = this.root.querySelector<HTMLInputElement>('#mp-server-url')?.value ?? '';
      const room = this.root.querySelector<HTMLInputElement>('#mp-room-id')?.value ?? '';
      this.multiplayer.connect(url, room || undefined);
    });
    this.root.querySelector('#mp-disconnect-btn')?.addEventListener('click', () => {
      this.multiplayer.exitRoom();
    });
    this.multiplayer.subscribe((state) => {
      this.mpState = state;
      if (this.mpStatusEl) {
        this.mpStatusEl.textContent = state.lastError
          ? `${state.status.toUpperCase()} · ${state.lastError}`
          : state.roomId
            ? `${state.status.toUpperCase()} · Room ${state.roomId} (${state.playerColor ?? 'spectator'})`
            : 'Offline mode · Local Stockfish active';
      }
      if (state.status === 'in_game' || state.status === 'ended') {
        this.syncUi();
      }
    });

    this.playWhiteBtn.addEventListener('click', () => void this.startNewGame('white'));
    this.playBlackBtn.addEventListener('click', () => void this.startNewGame('black'));
    this.root.querySelector('#play-restart')?.addEventListener('click', () => {
      void this.startNewGame(this.gameState.playerColor);
    });
    this.undoBtn.addEventListener('click', () => void this.undoLastMove());
    this.hintBtn.addEventListener('click', () => void this.requestHint());
    this.root.querySelector('#play-flip')?.addEventListener('click', () => {
      this.boardFlipped = !this.boardFlipped;
      this.syncUi();
    });
    this.resignBtn.addEventListener('click', () => void this.resignGame());
    this.root.querySelector('#play-send-analysis')?.addEventListener('click', () => {
      const pgn = formatPlayPgn(this.gameState);
      const games = importPgnText(pgn);
      if (games[0]) {
        this.onSendToAnalysis(games[0]);
      }
    });

    this.strengthSelectEl.addEventListener('change', () => {
      const nextPreset = this.strengthSelectEl.value as PlayStrengthPreset;
      this.gameState.strengthPreset = nextPreset;
      preferencesStore.update({ playStrength: nextPreset });
      void savePlayStateToDb(this.gameState);
      this.syncUi();
    });

    this.evalToggleEl.addEventListener('change', () => {
      this.showLiveEval = this.evalToggleEl.checked;
      this.evalBarEl.classList.toggle('hidden', !this.showLiveEval);
    });

    this.engine.subscribe((t) => this.onTelemetry(t));
  }

  private async restoreState(): Promise<void> {
    try {
      const saved = await loadPlayStateFromDb();
      if (saved) {
        this.gameState = {
          ...saved,
          positionHistory:
            saved.positionHistory && saved.positionHistory.length > 0
              ? saved.positionHistory
              : [normalizeRepetitionKey(saved.initialFen || INITIAL_FEN)],
          strengthPreset:
            saved.strengthPreset && saved.strengthPreset in PLAY_STRENGTH_PRESETS
              ? saved.strengthPreset
              : preferencesStore.get().playStrength,
        };
        this.strengthSelectEl.value = this.gameState.strengthPreset;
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
      this.hintLoading = false;
      await this.engine.stopActiveSearch();
    }
  }

  private async startNewGame(playerColor: Side): Promise<void> {
    if (this.thinkingAbort) {
      this.thinkingAbort.abort();
      this.thinkingAbort = null;
      this.engineThinking = false;
      this.hintLoading = false;
    }
    try {
      await this.engine.newGame();
    } catch (err) {
      this.telemetryEl.textContent = err instanceof Error ? err.message : 'Engine unavailable';
    }

    this.boardFlipped = false;
    this.hintArrow = null;
    this.hintBannerText = '';
    this.liveEval = { type: 'cp', value: 0 };

    const preset = (this.strengthSelectEl?.value as PlayStrengthPreset) || preferencesStore.get().playStrength;
    this.gameState = createPlayGameRecord(playerColor, preset);
    await savePlayStateToDb(this.gameState);
    this.syncUi();
    this.maybeTriggerEngineTurn();
  }

  private async undoLastMove(): Promise<void> {
    if (this.gameState.movesUci.length === 0) return;

    if (this.thinkingAbort) {
      this.thinkingAbort.abort();
      this.thinkingAbort = null;
      this.engineThinking = false;
      this.hintLoading = false;
      await this.engine.stopActiveSearch();
    }

    this.hintArrow = null;
    this.hintBannerText = '';
    this.gameState = undoPlayerMoveInRecord(this.gameState);
    await savePlayStateToDb(this.gameState);
    this.syncUi();
  }

  private async requestHint(): Promise<void> {
    if (this.gameState.status !== 'active' || this.engineThinking || this.hintLoading) return;
    this.hintLoading = true;
    this.hintBannerText = 'Calculating Stockfish 19 hint…';
    this.syncUi();

    const abort = new AbortController();
    this.thinkingAbort = abort;
    try {
      const res = await this.engine.searchFixed(this.gameState.fen, {
        movetime: 900,
        multiPv: 1,
        skillLevel: 20,
        limitStrength: false,
        signal: abort.signal,
      });
      const uci = res.bestmove;
      if (uci && uci.length >= 4 && uci !== '(none)') {
        const san = uciToSan(this.gameState.fen, uci);
        if (res.lines[0]?.eval) {
          this.liveEval = res.lines[0].eval;
        }
        this.hintArrow = {
          from: uci.slice(0, 2),
          to: uci.slice(2, 4),
          brush: 'green',
        };
        this.hintBannerText = `Hint: ${san} (${formatEvalShort(this.liveEval)})`;
      }
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        this.hintBannerText = `Hint failed: ${err instanceof Error ? err.message : 'engine error'}`;
      }
    } finally {
      this.hintLoading = false;
      this.thinkingAbort = null;
      this.syncUi();
    }
  }

  private async resignGame(): Promise<void> {
    if (this.gameState.status !== 'active') return;
    if (this.thinkingAbort) {
      this.thinkingAbort.abort();
      this.thinkingAbort = null;
      this.engineThinking = false;
      await this.engine.stopActiveSearch();
    }
    this.hintArrow = null;
    this.hintBannerText = '';
    this.gameState.status =
      this.gameState.playerColor === 'white' ? 'black_win' : 'white_win';
    this.gameState.reason = 'Resignation';
    this.gameState.updatedAt = Date.now();
    await savePlayStateToDb(this.gameState);
    this.syncUi();
  }

  private async handlePlayerMove(ev: BoardMoveEvent): Promise<void> {
    if (this.mpState.status === 'in_game') {
      this.multiplayer.sendMove(ev.uci);
      this.syncUi();
      return;
    }

    if (this.gameState.status !== 'active' || this.engineThinking) return;

    const updated = applyMoveToPlayRecord(this.gameState, ev.uci);
    if (!updated) {
      this.syncUi();
      return;
    }

    this.hintArrow = null;
    this.hintBannerText = '';
    this.gameState = updated;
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
      const preset =
        PLAY_STRENGTH_PRESETS[this.gameState.strengthPreset] ?? PLAY_STRENGTH_PRESETS.max;
      const res = await this.engine.requestEngineMove(this.gameState.fen, {
        movetimeMs: preset.movetimeMs,
        skillLevel: preset.skillLevel,
        limitStrength: preset.limitStrength,
        elo: preset.elo,
        signal: this.thinkingAbort.signal,
      });

      if (res.lines[0]?.eval) {
        this.liveEval = res.lines[0].eval;
      }

      if (!res.bestmove || res.bestmove === '(none)') {
        return;
      }

      const next = applyMoveToPlayRecord(this.gameState, res.bestmove);
      if (!next) return;
      this.gameState = next;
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
    } else if (this.hintLoading) {
      this.telemetryEl.textContent = `Hint · d${t.depth}`;
    } else if (t.status === 'ready') {
      this.telemetryEl.textContent = t.depth > 0 ? `d${t.depth} · ${t.nps} nps` : 'Ready';
    }
  }

  private getEffectiveOrientation(): Side {
    if (!this.boardFlipped) return this.gameState.playerColor;
    return this.gameState.playerColor === 'white' ? 'black' : 'white';
  }

  private syncUi(): void {
    const orientation = this.getEffectiveOrientation();
    const lastMove = this.gameState.movesUci[this.gameState.movesUci.length - 1];
    const interactiveColor =
      this.gameState.status === 'active' && !this.engineThinking
        ? this.gameState.playerColor
        : 'none';

    const arrows = this.hintArrow ? [this.hintArrow] : [];
    this.board.setPosition({
      fen: this.gameState.fen,
      lastMoveUci: lastMove,
      orientation,
      interactiveColor,
      arrows,
    });

    // Sync eval bar
    this.evalBarEl.classList.toggle('flipped', orientation === 'black');
    this.evalBarEl.classList.toggle('hidden', !this.showLiveEval);
    const pct = evalToWhiteBarPercent(this.liveEval);
    this.evalFillEl.style.height = `${pct}%`;
    this.evalScoreEl.textContent = formatEvalShort(this.liveEval);

    // Sync player & opponent captured material strips
    const preset =
      PLAY_STRENGTH_PRESETS[this.gameState.strengthPreset] ?? PLAY_STRENGTH_PRESETS.max;
    this.specLabelEl.textContent = preset.specText;

    const topSide: Side = orientation === 'white' ? 'black' : 'white';
    const bottomSide: Side = orientation;
    const setup = parseFen(this.gameState.fen);
    const turn: Side = setup.isOk ? setup.value.turn : 'white';

    const labelForSide = (s: Side) =>
      s === this.gameState.playerColor ? 'You' : `Stockfish 19 (${preset.shortLabel})`;

    this.topStripEl.innerHTML = `
      <div class="strip-player">
        <span class="side-piece-dot ${topSide}"></span>
        <span class="strip-name">${labelForSide(topSide)}</span>
        ${turn === topSide && this.gameState.status === 'active' ? '<span class="turn-dot"></span>' : ''}
      </div>
      <div class="strip-material">${renderCapturedStripHtml(this.gameState.fen, topSide)}</div>
    `;

    this.bottomStripEl.innerHTML = `
      <div class="strip-player">
        <span class="side-piece-dot ${bottomSide}"></span>
        <span class="strip-name">${labelForSide(bottomSide)}</span>
        ${turn === bottomSide && this.gameState.status === 'active' ? '<span class="turn-dot"></span>' : ''}
      </div>
      <div class="strip-material">${renderCapturedStripHtml(this.gameState.fen, bottomSide)}</div>
    `;

    this.playWhiteBtn.classList.toggle('gold', this.gameState.playerColor === 'white');
    this.playBlackBtn.classList.toggle('gold', this.gameState.playerColor === 'black');
    this.undoBtn.disabled = this.gameState.movesUci.length === 0;
    this.hintBtn.disabled = this.gameState.status !== 'active' || this.engineThinking || this.hintLoading;
    this.resignBtn.disabled = this.gameState.status !== 'active';

    if (this.gameState.status !== 'active') {
      const winner =
        this.gameState.status === 'white_win'
          ? 'White wins'
          : this.gameState.status === 'black_win'
            ? 'Black wins'
            : 'Draw';
      this.statusBannerEl.textContent = `${winner} — ${this.gameState.reason}`;
      this.statusBannerEl.className = 'play-status-banner finished';
    } else if (this.hintBannerText) {
      this.statusBannerEl.textContent = this.hintBannerText;
      this.statusBannerEl.className = 'play-status-banner hint-active';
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
        const isLastW = i === this.gameState.movesSan.length - 1;
        const isLastB = i + 1 === this.gameState.movesSan.length - 1;
        pairs.push(
          `<div class="play-move-pair">
             <span class="mv-num">${num}.</span>
             <span class="${isLastW ? 'play-last-mv' : ''}">${w}</span>
             <span class="${isLastB ? 'play-last-mv' : ''}">${b}</span>
           </div>`
        );
      }
      this.movesListEl.innerHTML = pairs.join('');
    }
  }
}
