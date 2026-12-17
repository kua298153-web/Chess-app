import { Chess } from 'chessops/chess';
import { INITIAL_FEN, makeFen, parseFen } from 'chessops/fen';
import { makeSanAndPlay } from 'chessops/san';
import { parseUci } from 'chessops/util';
import type { EngineManager } from '../engine/EngineManager.ts';
import {
  evalToWhiteBarPercent,
  formatEvalShort,
} from '../engine/uciParser.ts';
import {
  classificationLabel,
  computeGameAccuracySummary,
  isQuestionableClassification,
} from '../analysis/accuracy.ts';
import {
  CONFIGURABLE_DEPTHS,
  generateMoveExplanation,
  getAnalysisButtonState,
  runProgressiveFullGameAnalysis,
} from '../analysis/gameAnalyzer.ts';
import { renderCapturedStripHtml } from '../analysis/material.ts';
import {
  convertOnlineGameToStoredGame,
  fetchChessComGames,
  fetchLichessGames,
  type OnlineGameSummary,
} from '../analysis/onlineImport.ts';
import { detectOpeningForPath } from '../analysis/openings.ts';
import {
  createSampleMasterGame,
  exportGameToPgn,
  findNodeById,
  findPathToNode,
  getMainlineNodes,
  importFenText,
  importPgnText,
  recalcSummaryMetadata,
} from '../analysis/pgnService.ts';
import { sharedAnalysisCache } from '../storage/analysisCache.ts';
import {
  deleteGameFromDb,
  loadAllGamesFromDb,
  saveGameToDb,
} from '../storage/db.ts';
import type {
  EngineLine,
  EngineTelemetry,
  MoveClassification,
  MoveExplanation,
  MoveNode,
  Side,
  StoredGame,
} from '../types/chess.ts';
import { BoardView, type BoardArrow, type BoardMoveEvent, type DrawBrush } from './BoardView.ts';
import { renderExplorerTabView, type ExplorerViewState } from './ExplorerTabView.ts';
import { renderReportTabView } from './ReportTabView.ts';

type SubTab = 'moves' | 'report' | 'explorer' | 'pgn';

interface ReplaySession {
  title: string;
  startFen: string;
  movesUci: string[];
  movesSan: string[];
  stepIndex: number; // 0 = startFen, 1..movesUci.length
  fens: string[];
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function formatCompactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function badgeSymbol(c: MoveClassification): string {
  switch (c) {
    case 'brilliant':
      return '!!';
    case 'great':
      return '!';
    case 'best':
      return '★';
    case 'excellent':
      return '✓';
    case 'good':
      return '·';
    case 'inaccuracy':
      return '?!';
    case 'mistake':
      return '?';
    case 'blunder':
      return '??';
    case 'missed_win':
      return '⊗';
  }
}

export class AnalysisSection {
  private root: HTMLElement;
  private engine: EngineManager;
  private board!: BoardView;

  private currentGame!: StoredGame;
  private savedGames: StoredGame[] = [];
  private activeNodeId: string | null = null;
  private activeTab: SubTab = 'moves';
  private activeBrush: DrawBrush | null = null;
  private configuredDepth = 14;
  private explorerState: ExplorerViewState = { useOnline: false, db: 'masters' };
  private onlineSearchResults: OnlineGameSummary[] = [];
  private onlineImportLoading = false;

  private infiniteActive = false;
  private infiniteLines: EngineLine[] = [];
  private fullAnalysisAbort: AbortController | null = null;
  private fullAnalysisProgress: {
    running: boolean;
    ply: number;
    total: number;
    depth: number;
  } = { running: false, ply: 0, total: 0, depth: 0 };

  private replaySession: ReplaySession | null = null;
  private explainingNodeId: string | null = null;
  private statusNotice = '';

  // DOM refs
  private evalBarEl!: HTMLElement;
  private evalFillEl!: HTMLElement;
  private evalTextEl!: HTMLElement;
  private topStripEl!: HTMLElement;
  private bottomStripEl!: HTMLElement;
  private engineMetaEl!: HTMLElement;
  private linesEl!: HTMLElement;
  private depthSelectEl!: HTMLSelectElement;
  private infiniteBtn!: HTMLButtonElement;
  private fullAnalyzeBtn!: HTMLButtonElement;
  private deepenBtn!: HTMLButtonElement;
  private tabContentEl!: HTMLElement;
  private tabButtons!: NodeListOf<HTMLButtonElement>;
  private replayBannerEl!: HTMLElement;
  private openingBannerEl!: HTMLElement;

  constructor(root: HTMLElement, engine: EngineManager) {
    this.root = root;
    this.engine = engine;
    this.currentGame = createSampleMasterGame();
    this.savedGames = [this.currentGame];
    this.renderShell();
    this.syncUiAfterPositionChange();
    void this.initData();
  }

  private renderShell(): void {
    this.root.innerHTML = `
      <div class="analysis-layout">
        <div class="board-column">
          <div class="player-strip top" id="analysis-top-strip"></div>

          <div class="board-stage">
            <div class="eval-bar" id="analysis-eval-bar" aria-label="Engine evaluation bar">
              <div class="eval-bar-white" id="analysis-eval-fill" style="height: 50%"></div>
              <span class="eval-bar-score" id="analysis-eval-score">0.00</span>
            </div>
            <div class="board-frame" id="analysis-board-container"></div>
          </div>

          <div class="player-strip bottom" id="analysis-bottom-strip"></div>

          <div class="replay-banner hidden" id="analysis-replay-banner"></div>

          <div class="board-controls">
            <button type="button" class="ctrl-btn" id="nav-start" aria-label="Go to start">|&lt;</button>
            <button type="button" class="ctrl-btn" id="nav-prev" aria-label="Previous move">&lt;</button>
            <button type="button" class="ctrl-btn" id="nav-next" aria-label="Next move">&gt;</button>
            <button type="button" class="ctrl-btn" id="nav-end" aria-label="Go to end">&gt;|</button>
            <button type="button" class="ctrl-btn" id="nav-flip" aria-label="Flip board">Flip</button>
          </div>

          <div class="annotation-bar" aria-label="Board arrow and circle annotation tools">
            <span class="anno-label">Draw:</span>
            <button type="button" class="anno-brush green" data-brush="green" aria-label="Green arrow or circle brush">G</button>
            <button type="button" class="anno-brush red" data-brush="red" aria-label="Red arrow or circle brush">R</button>
            <button type="button" class="anno-brush blue" data-brush="blue" aria-label="Blue arrow or circle brush">B</button>
            <button type="button" class="anno-brush yellow" data-brush="yellow" aria-label="Yellow arrow or circle brush">Y</button>
            <button type="button" class="anno-clear" id="btn-clear-drawings" aria-label="Clear board arrows and circles">Clear</button>
            <span class="anno-hint" id="anno-mode-hint">Normal move input</span>
          </div>

          <div class="engine-strip">
            <div class="engine-strip-top">
              <div class="engine-telemetry" id="analysis-engine-meta">Stockfish 19 · Standby</div>
              <div class="engine-actions">
                <select id="analysis-depth-select" class="ashlok-select compact" aria-label="Analysis target depth">
                  ${CONFIGURABLE_DEPTHS.map(
                    (d) =>
                      `<option value="${d}" ${d === this.configuredDepth ? 'selected' : ''}>Depth ${d}</option>`
                  ).join('')}
                </select>
                <button type="button" class="pill-btn accent" id="btn-infinite-toggle">Infinite</button>
                <button type="button" class="pill-btn gold" id="btn-full-analyze">Analyze Game</button>
                <button type="button" class="pill-btn ghost hidden" id="btn-deepen-analyze">d18</button>
              </div>
            </div>
            <div class="engine-lines" id="analysis-engine-lines"></div>
          </div>
        </div>

        <div class="inspector-column">
          <div class="game-header-bar" id="analysis-game-header"></div>
          <div class="opening-eco-bar" id="analysis-opening-banner"></div>

          <div class="subtabs" role="tablist">
            <button type="button" class="subtab active" data-tab="moves" role="tab">Moves</button>
            <button type="button" class="subtab" data-tab="report" role="tab">Report</button>
            <button type="button" class="subtab" data-tab="explorer" role="tab">Explorer</button>
            <button type="button" class="subtab" data-tab="pgn" role="tab">Import</button>
          </div>

          <div class="subtab-body" id="analysis-tab-content"></div>
        </div>
      </div>
    `;

    const boardContainer = this.root.querySelector<HTMLElement>('#analysis-board-container')!;
    this.board = new BoardView(boardContainer, (ev) => this.handleBoardMove(ev));

    this.evalBarEl = this.root.querySelector('#analysis-eval-bar')!;
    this.evalFillEl = this.root.querySelector('#analysis-eval-fill')!;
    this.evalTextEl = this.root.querySelector('#analysis-eval-score')!;
    this.topStripEl = this.root.querySelector('#analysis-top-strip')!;
    this.bottomStripEl = this.root.querySelector('#analysis-bottom-strip')!;
    this.engineMetaEl = this.root.querySelector('#analysis-engine-meta')!;
    this.linesEl = this.root.querySelector('#analysis-engine-lines')!;
    this.depthSelectEl = this.root.querySelector('#analysis-depth-select')!;
    this.infiniteBtn = this.root.querySelector('#btn-infinite-toggle')!;
    this.fullAnalyzeBtn = this.root.querySelector('#btn-full-analyze')!;
    this.deepenBtn = this.root.querySelector('#btn-deepen-analyze')!;
    this.tabContentEl = this.root.querySelector('#analysis-tab-content')!;
    this.tabButtons = this.root.querySelectorAll('.subtab');
    this.replayBannerEl = this.root.querySelector('#analysis-replay-banner')!;
    this.openingBannerEl = this.root.querySelector('#analysis-opening-banner')!;

    this.root.querySelector('#nav-start')?.addEventListener('click', () => this.goToStart());
    this.root.querySelector('#nav-prev')?.addEventListener('click', () => this.goPrev());
    this.root.querySelector('#nav-next')?.addEventListener('click', () => this.goNext());
    this.root.querySelector('#nav-end')?.addEventListener('click', () => this.goToEnd());
    this.root.querySelector('#nav-flip')?.addEventListener('click', () => {
      this.board.flip();
      this.renderPlayerStrips();
      this.syncEvalBarOrientation();
    });

    const brushButtons = this.root.querySelectorAll<HTMLButtonElement>('.anno-brush');
    const annoHint = this.root.querySelector<HTMLElement>('#anno-mode-hint')!;
    brushButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const chosen = btn.dataset.brush as DrawBrush;
        this.activeBrush = this.activeBrush === chosen ? null : chosen;
        this.board.setAnnotationBrush(this.activeBrush);
        brushButtons.forEach((b) => b.classList.toggle('active', b.dataset.brush === this.activeBrush));
        annoHint.textContent = this.activeBrush
          ? `Drawing ${this.activeBrush} shapes (tap square / drag arrow)`
          : 'Normal move input';
      });
    });

    this.root.querySelector('#btn-clear-drawings')?.addEventListener('click', () => {
      this.board.clearDrawings();
    });

    this.depthSelectEl.addEventListener('change', () => {
      const nextDepth = Number(this.depthSelectEl.value) || 14;
      this.configuredDepth = nextDepth;
      this.updateActionButtons();
    });

    this.infiniteBtn.addEventListener('click', () => void this.toggleInfiniteAnalysis());
    this.fullAnalyzeBtn.addEventListener('click', () => {
      const state = getAnalysisButtonState(
        this.currentGame,
        this.fullAnalysisProgress.running,
        this.configuredDepth
      );
      void this.toggleFullGameAnalysis(state.primaryTargetDepth);
    });
    this.deepenBtn.addEventListener('click', () => void this.toggleFullGameAnalysis(18));

    this.tabButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeTab = btn.dataset.tab as SubTab;
        this.tabButtons.forEach((b) => b.classList.toggle('active', b === btn));
        this.renderActiveTab();
      });
    });

    this.engine.subscribe((t) => this.onEngineTelemetry(t));
  }

  private async initData(): Promise<void> {
    try {
      const loaded = await loadAllGamesFromDb();
      if (loaded.length > 0) {
        this.savedGames = loaded;
        this.currentGame = loaded[0];
        this.activeNodeId = null;
        this.syncUiAfterPositionChange();
      } else {
        await saveGameToDb(this.currentGame);
        this.savedGames = [this.currentGame];
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('[AnalysisSection] IndexedDB unavailable, using in-memory storage:', msg);
      this.statusNotice = `Offline database unavailable (${msg}). Changes remain active in memory.`;
      this.renderActiveTab();
    }
  }

  async loadExternalGame(game: StoredGame): Promise<void> {
    await this.stopAllAnalysis();
    this.currentGame = game;
    try {
      await saveGameToDb(game);
      this.savedGames = await loadAllGamesFromDb();
    } catch (err) {
      console.warn('[AnalysisSection] Failed saving external game to IndexedDB:', err);
      this.savedGames = [game, ...this.savedGames.filter((g) => g.id !== game.id)];
    }
    this.activeNodeId = null;
    this.replaySession = null;
    this.activeTab = 'moves';
    this.tabButtons.forEach((b) => b.classList.toggle('active', b.dataset.tab === 'moves'));
    this.syncUiAfterPositionChange();
  }

  async onSectionDeactivated(): Promise<void> {
    await this.stopAllAnalysis();
  }

  onSectionActivated(): void {
    this.board.redraw();
  }

  private async stopAllAnalysis(): Promise<void> {
    this.infiniteActive = false;
    if (this.fullAnalysisAbort) {
      this.fullAnalysisAbort.abort();
      this.fullAnalysisAbort = null;
    }
    this.fullAnalysisProgress.running = false;
    await this.engine.stopActiveSearch();
    this.updateActionButtons();
  }

  private getActivePositionFen(): string {
    if (this.replaySession) {
      return this.replaySession.fens[this.replaySession.stepIndex] ?? this.replaySession.startFen;
    }
    const node = findNodeById(this.currentGame.rootChildren, this.activeNodeId);
    return node ? node.fenAfter : this.currentGame.initialFen;
  }

  private getActiveLastMoveUci(): string | undefined {
    if (this.replaySession) {
      const idx = this.replaySession.stepIndex;
      return idx > 0 ? this.replaySession.movesUci[idx - 1] : undefined;
    }
    const node = findNodeById(this.currentGame.rootChildren, this.activeNodeId);
    return node?.uci;
  }

  private handleBoardMove(ev: BoardMoveEvent): void {
    this.replaySession = null;

    const parentNode = findNodeById(this.currentGame.rootChildren, this.activeNodeId);
    const siblingList = parentNode ? parentNode.children : this.currentGame.rootChildren;

    const existing = siblingList.find((c) => c.uci === ev.uci);
    if (existing) {
      this.activeNodeId = existing.id;
      this.syncUiAfterPositionChange();
      return;
    }

    const setup = parseFen(ev.fenBefore);
    let turn: Side = 'white';
    let fullmoves = 1;
    if (setup.isOk) {
      turn = setup.value.turn;
      fullmoves = setup.value.fullmoves;
    }

    const newNode: MoveNode = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      ply: (parentNode?.ply ?? 0) + 1,
      san: ev.san,
      uci: ev.uci,
      fenBefore: ev.fenBefore,
      fenAfter: ev.fenAfter,
      turn,
      moveNumber: fullmoves,
      comments: [],
      nags: [],
      children: [],
      parentId: parentNode?.id ?? null,
    };

    siblingList.push(newNode);
    this.currentGame.totalMainlinePlies = getMainlineNodes(this.currentGame.rootChildren).length;
    this.currentGame.updatedAt = Date.now();
    this.activeNodeId = newNode.id;
    void saveGameToDb(this.currentGame);
    this.syncUiAfterPositionChange();
  }

  private goToStart(): void {
    if (this.replaySession) {
      this.replaySession.stepIndex = 0;
      this.syncBoardAndBanner();
      return;
    }
    this.activeNodeId = null;
    this.syncUiAfterPositionChange();
  }

  private goPrev(): void {
    if (this.replaySession) {
      this.replaySession.stepIndex = Math.max(0, this.replaySession.stepIndex - 1);
      this.syncBoardAndBanner();
      return;
    }
    const node = findNodeById(this.currentGame.rootChildren, this.activeNodeId);
    this.activeNodeId = node?.parentId ?? null;
    this.syncUiAfterPositionChange();
  }

  private goNext(): void {
    if (this.replaySession) {
      this.replaySession.stepIndex = Math.min(
        this.replaySession.fens.length - 1,
        this.replaySession.stepIndex + 1
      );
      this.syncBoardAndBanner();
      return;
    }
    const node = findNodeById(this.currentGame.rootChildren, this.activeNodeId);
    const next = node ? node.children[0] : this.currentGame.rootChildren[0];
    if (next) {
      this.activeNodeId = next.id;
      this.syncUiAfterPositionChange();
    }
  }

  private goToEnd(): void {
    if (this.replaySession) {
      this.replaySession.stepIndex = this.replaySession.fens.length - 1;
      this.syncBoardAndBanner();
      return;
    }
    let current = findNodeById(this.currentGame.rootChildren, this.activeNodeId);
    if (!current) current = this.currentGame.rootChildren[0] ?? null;
    while (current && current.children[0]) {
      current = current.children[0];
    }
    if (current) {
      this.activeNodeId = current.id;
      this.syncUiAfterPositionChange();
    }
  }

  private selectNode(nodeId: string | null): void {
    this.replaySession = null;
    this.activeNodeId = nodeId;
    this.syncUiAfterPositionChange();
  }

  private syncEvalBarOrientation(): void {
    const flipped = this.board.getOrientation() === 'black';
    this.evalBarEl.classList.toggle('flipped', flipped);
  }

  private renderPlayerStrips(): void {
    const fen = this.getActivePositionFen();
    const orientation = this.board.getOrientation();
    const topSide: Side = orientation === 'white' ? 'black' : 'white';
    const bottomSide: Side = orientation;

    const setup = parseFen(fen);
    const turn: Side = setup.isOk ? setup.value.turn : 'white';

    const renderBar = (side: Side): string => {
      const name = side === 'white' ? this.currentGame.white : this.currentGame.black;
      const isTurn = turn === side;
      return `
        <div class="strip-player">
          <span class="side-piece-dot ${side}"></span>
          <span class="strip-name">${escapeHtml(name)}</span>
          ${isTurn ? '<span class="turn-dot" title="To move"></span>' : ''}
        </div>
        <div class="strip-material">${renderCapturedStripHtml(fen, side)}</div>
      `;
    };

    this.topStripEl.innerHTML = renderBar(topSide);
    this.bottomStripEl.innerHTML = renderBar(bottomSide);
  }

  private renderOpeningBanner(): void {
    if (!this.openingBannerEl) return;
    const path = this.activeNodeId
      ? findPathToNode(this.currentGame.rootChildren, this.activeNodeId)
      : getMainlineNodes(this.currentGame.rootChildren);
    const opening = detectOpeningForPath(this.currentGame.initialFen, path);

    if (opening) {
      this.openingBannerEl.innerHTML = `
        <span class="eco-code">${escapeHtml(opening.eco)}</span>
        <span class="eco-name">${escapeHtml(opening.name)}${
          opening.variation ? ` · <span class="eco-var">${escapeHtml(opening.variation)}</span>` : ''
        }</span>
      `;
    } else if (this.currentGame.initialFen !== INITIAL_FEN) {
      this.openingBannerEl.innerHTML = `
        <span class="eco-code">FEN</span>
        <span class="eco-name">Custom Starting Position</span>
      `;
    } else {
      this.openingBannerEl.innerHTML = `
        <span class="eco-code">—</span>
        <span class="eco-name">Starting Position · Play moves to detect ECO opening</span>
      `;
    }
  }

  private syncUiAfterPositionChange(): void {
    this.syncBoardAndBanner();
    this.syncEvalBarOrientation();
    this.renderHeader();
    this.renderOpeningBanner();
    this.renderActiveTab();
    this.updateActionButtons();

    if (this.infiniteActive) {
      void this.engine.startInfiniteAnalysis(this.getActivePositionFen(), 3, (lines) => {
        this.infiniteLines = lines;
        this.drawEvalAndLines(lines);
      });
    } else {
      const activeNode = findNodeById(this.currentGame.rootChildren, this.activeNodeId);
      if (activeNode?.analysis) {
        const storedMultiPv = activeNode.analysis.multiPvLines;
        if (storedMultiPv && storedMultiPv.length > 0) {
          this.drawEvalAndLines(storedMultiPv, activeNode.fenBefore, activeNode.analysis.playedEvalWhite);
        } else {
          const fallbackLine: EngineLine = {
            multipv: 1,
            depth: activeNode.analysis.depth,
            seldepth: activeNode.analysis.depth,
            nodes: 0,
            nps: 0,
            timeMs: 0,
            eval: activeNode.analysis.playedEvalWhite,
            wdl: activeNode.analysis.playedWdlMover,
            pv: activeNode.analysis.bestPvUci,
            sanPv: activeNode.analysis.bestPvSan,
          };
          this.drawEvalAndLines([fallbackLine], activeNode.fenBefore);
        }
      } else {
        this.drawEvalAndLines([]);
      }
    }
  }

  private syncBoardAndBanner(): void {
    const fen = this.getActivePositionFen();
    const lastMoveUci = this.getActiveLastMoveUci();
    const arrows: BoardArrow[] = [];

    if (!this.replaySession) {
      if (this.infiniteActive && this.infiniteLines[0]?.pv[0]) {
        const uci = this.infiniteLines[0].pv[0];
        if (uci.length >= 4) {
          arrows.push({ from: uci.slice(0, 2), to: uci.slice(2, 4), brush: 'green' });
        }
        const secondUci = this.infiniteLines[1]?.pv[0];
        if (secondUci && secondUci.length >= 4) {
          arrows.push({ from: secondUci.slice(0, 2), to: secondUci.slice(2, 4), brush: 'blue' });
        }
      } else {
        const node = findNodeById(this.currentGame.rootChildren, this.activeNodeId);
        if (node?.analysis && isQuestionableClassification(node.analysis.classification)) {
          const bestUci = node.analysis.bestMoveUci;
          if (bestUci.length >= 4) {
            arrows.push({ from: bestUci.slice(0, 2), to: bestUci.slice(2, 4), brush: 'green' });
          }
          const refUci = node.analysis.explanation?.opponentRefutationUci[0];
          if (refUci && refUci.length >= 4) {
            arrows.push({ from: refUci.slice(0, 2), to: refUci.slice(2, 4), brush: 'red' });
          }
        } else if (node?.analysis?.bestMoveUci && node.analysis.bestMoveUci.length >= 4) {
          arrows.push({
            from: node.analysis.bestMoveUci.slice(0, 2),
            to: node.analysis.bestMoveUci.slice(2, 4),
            brush: 'green',
          });
          const altUci = node.analysis.multiPvLines?.[1]?.pv[0];
          if (altUci && altUci.length >= 4 && altUci !== node.analysis.bestMoveUci) {
            arrows.push({ from: altUci.slice(0, 2), to: altUci.slice(2, 4), brush: 'blue' });
          }
        }
      }
    }

    this.board.setPosition({
      fen,
      lastMoveUci,
      interactiveColor: this.replaySession ? 'none' : 'both',
      arrows,
    });

    this.renderPlayerStrips();

    if (this.replaySession) {
      const s = this.replaySession;
      this.replayBannerEl.classList.remove('hidden');
      this.replayBannerEl.innerHTML = `
        <div class="replay-info">
          <strong>${escapeHtml(s.title)}</strong>
          <span>Step ${s.stepIndex}/${s.movesSan.length} ${
            s.stepIndex > 0 ? `· ${escapeHtml(s.movesSan[s.stepIndex - 1])}` : '· Start'
          }</span>
        </div>
        <button type="button" class="pill-btn ghost" id="btn-exit-replay">Exit Replay</button>
      `;
      this.replayBannerEl
        .querySelector('#btn-exit-replay')
        ?.addEventListener('click', () => {
          this.replaySession = null;
          this.syncUiAfterPositionChange();
        });
    } else {
      this.replayBannerEl.classList.add('hidden');
      this.replayBannerEl.innerHTML = '';
    }
  }

  private drawEvalAndLines(
    lines: EngineLine[],
    replayBaseFen?: string,
    overrideBarEval?: EngineLine['eval']
  ): void {
    const top = lines[0];
    const barEval = overrideBarEval ?? top?.eval;
    if (barEval) {
      const pct = evalToWhiteBarPercent(barEval);
      this.evalFillEl.style.height = `${pct}%`;
      this.evalTextEl.textContent = formatEvalShort(barEval);
    } else {
      this.evalFillEl.style.height = '50%';
      this.evalTextEl.textContent = '0.00';
    }

    if (lines.length === 0) {
      this.linesEl.innerHTML = `<div class="engine-line-placeholder">Tap <strong>Infinite</strong> for MultiPV-3 analysis or <strong>Analyze Game</strong> for full-game scoring.</div>`;
      return;
    }

    const baseFen = replayBaseFen ?? this.getActivePositionFen();

    this.linesEl.innerHTML = lines
      .slice(0, 3)
      .map((line, idx) => {
        const wdl = line.wdl;
        const wdlStr = wdl
          ? `W${Math.round(wdl.win / 10)} D${Math.round(wdl.draw / 10)} L${Math.round(wdl.loss / 10)}`
          : '';
        return `
          <button type="button" class="engine-line-row clickable" data-pv-idx="${idx}" title="Tap to preview engine variation on board">
            <span class="pv-rank">#${idx + 1}</span>
            <span class="line-score ${line.eval.value >= 0 ? 'pos' : 'neg'}">${escapeHtml(
              formatEvalShort(line.eval)
            )}</span>
            <span class="line-depth">d${line.depth}</span>
            <span class="line-pv">${escapeHtml(line.sanPv.join(' '))}</span>
            ${wdlStr ? `<span class="line-wdl">${wdlStr}</span>` : ''}
          </button>
        `;
      })
      .join('');

    this.linesEl.querySelectorAll<HTMLButtonElement>('.engine-line-row').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.pvIdx ?? '0');
        const line = lines[idx];
        if (!line || line.pv.length === 0) return;
        this.startReplaySession(
          `Stockfish Line #${idx + 1} (${formatEvalShort(line.eval)}, d${line.depth})`,
          baseFen,
          line.pv,
          line.sanPv
        );
      });
    });
  }

  private onEngineTelemetry(t: EngineTelemetry): void {
    if (this.fullAnalysisProgress.running) {
      const p = this.fullAnalysisProgress;
      this.engineMetaEl.textContent = `Full Analysis d${p.depth} · Move ${p.ply}/${p.total} · ${formatCompactCount(
        t.nps
      )} nps`;
      return;
    }

    if (t.status === 'analyzing') {
      this.engineMetaEl.textContent = `Infinite · d${t.depth}/${t.seldepth} · ${formatCompactCount(
        t.nodes
      )} nodes · ${formatCompactCount(t.nps)} nps`;
      if (this.infiniteActive) {
        this.infiniteLines = t.lines;
        this.drawEvalAndLines(t.lines);
        this.syncBoardAndBanner();
      }
    } else if (t.status === 'downloading') {
      const pct = Math.round(t.downloadProgress * 100);
      this.engineMetaEl.textContent = `Loading Stockfish 19 WASM… ${pct}%`;
    } else if (t.status === 'verifying') {
      this.engineMetaEl.textContent = 'Verifying Stockfish 19 binary…';
    } else if (t.status === 'error') {
      this.engineMetaEl.textContent = `Engine error: ${t.errorMessage ?? 'unknown'}`;
    } else {
      this.engineMetaEl.textContent = `${t.engineName} · Ready${
        t.cachedOffline ? ' · Offline Verified' : ''
      }`;
    }
  }

  private async toggleInfiniteAnalysis(): Promise<void> {
    if (this.infiniteActive) {
      this.infiniteActive = false;
      await this.engine.stopActiveSearch();
      this.updateActionButtons();
      return;
    }

    if (this.fullAnalysisAbort) {
      this.fullAnalysisAbort.abort();
      this.fullAnalysisAbort = null;
      this.fullAnalysisProgress.running = false;
    }

    this.infiniteActive = true;
    this.updateActionButtons();
    try {
      await this.engine.startInfiniteAnalysis(this.getActivePositionFen(), 3, (lines) => {
        this.infiniteLines = lines;
        this.drawEvalAndLines(lines);
      });
    } catch (err) {
      this.infiniteActive = false;
      this.statusNotice = `Engine error: ${err instanceof Error ? err.message : 'failed to start infinite search'}`;
      this.updateActionButtons();
      this.renderActiveTab();
    }
  }

  private async toggleFullGameAnalysis(targetDepth: number): Promise<void> {
    if (this.fullAnalysisProgress.running) {
      this.fullAnalysisAbort?.abort();
      this.fullAnalysisAbort = null;
      this.fullAnalysisProgress.running = false;
      await this.engine.stopActiveSearch();
      await saveGameToDb(this.currentGame);
      this.updateActionButtons();
      this.renderActiveTab();
      return;
    }

    if (this.infiniteActive) {
      this.infiniteActive = false;
      await this.engine.stopActiveSearch();
    }

    const abort = new AbortController();
    this.fullAnalysisAbort = abort;
    const total = getMainlineNodes(this.currentGame.rootChildren).length;
    this.fullAnalysisProgress = {
      running: true,
      ply: this.currentGame.analysisCompletedPlies,
      total,
      depth: targetDepth >= 18 ? 18 : 10,
    };
    this.updateActionButtons();

    await runProgressiveFullGameAnalysis(
      this.engine,
      this.currentGame,
      targetDepth,
      abort.signal,
      {
        onProgress: (updated, ply, totalPlies, passDepth) => {
          this.currentGame = updated;
          this.fullAnalysisProgress = {
            running: true,
            ply,
            total: totalPlies,
            depth: passDepth,
          };
          this.renderHeader();
          this.renderActiveTab();
        },
        onComplete: async (updated) => {
          this.currentGame = updated;
          this.fullAnalysisAbort = null;
          this.fullAnalysisProgress.running = false;
          this.savedGames = await loadAllGamesFromDb();
          this.updateActionButtons();
          this.syncUiAfterPositionChange();
        },
        onError: (err) => {
          this.fullAnalysisAbort = null;
          this.fullAnalysisProgress.running = false;
          this.statusNotice = `Analysis paused: ${err.message}`;
          this.updateActionButtons();
          this.renderActiveTab();
        },
      }
    );
  }

  private updateActionButtons(): void {
    this.infiniteBtn.textContent = this.infiniteActive ? 'Stop Infinite' : 'Infinite';
    this.infiniteBtn.classList.toggle('active-stop', this.infiniteActive);

    const state = getAnalysisButtonState(
      this.currentGame,
      this.fullAnalysisProgress.running,
      this.configuredDepth
    );
    this.fullAnalyzeBtn.textContent = state.primaryLabel;
    this.fullAnalyzeBtn.classList.toggle('active-stop', this.fullAnalysisProgress.running);
    this.deepenBtn.classList.toggle('hidden', !state.showDeepen);
    if (this.depthSelectEl) {
      this.depthSelectEl.disabled = this.fullAnalysisProgress.running;
    }
  }

  private renderHeader(): void {
    const el = this.root.querySelector('#analysis-game-header');
    if (!el || !this.currentGame) return;
    const summary = this.currentGame.accuracySummary;
    const accChip = summary
      ? `<span class="acc-chip ${summary.provisional ? 'provisional' : 'final'}">
           Ashlok ${summary.overall.toFixed(1)}%${summary.provisional ? ' · Provisional' : ''}
         </span>`
      : `<span class="acc-chip muted">Unanalyzed</span>`;

    el.innerHTML = `
      <div class="game-title-wrap">
        <div class="game-title">${escapeHtml(this.currentGame.white)} vs ${escapeHtml(
          this.currentGame.black
        )}</div>
        <div class="game-subtitle">${escapeHtml(this.currentGame.event)} · ${escapeHtml(
          this.currentGame.result
        )}</div>
      </div>
      ${accChip}
    `;
  }

  private renderActiveTab(): void {
    if (!this.currentGame) return;
    if (this.activeTab === 'moves') {
      this.renderMovesTab();
    } else if (this.activeTab === 'report') {
      this.renderReportTab();
    } else if (this.activeTab === 'explorer') {
      this.renderExplorerTab();
    } else {
      this.renderPgnTab();
    }
  }

  private renderMovesTab(): void {
    const activeNode = findNodeById(this.currentGame.rootChildren, this.activeNodeId);
    const activePathIds = new Set(
      this.activeNodeId ? findPathToNode(this.currentGame.rootChildren, this.activeNodeId).map((n) => n.id) : []
    );

    const renderBranchHtml = (nodes: MoveNode[], isVariation = false): string => {
      if (nodes.length === 0) return '';
      const parts: string[] = [];
      let cur: MoveNode | undefined = nodes[0];
      let forceNumber = true;

      while (cur) {
        const isActive = cur.id === this.activeNodeId;
        const inPath = activePathIds.has(cur.id);
        const cls = cur.analysis?.classification;
        const showNum = cur.turn === 'white' || forceNumber;
        const numPrefix = showNum
          ? `<span class="mv-num">${cur.moveNumber}${cur.turn === 'white' ? '.' : '...'}</span>`
          : '';
        const badge = cls
          ? `<span class="mv-badge cls-${cls}" title="${classificationLabel(cls)}">${badgeSymbol(cls)}</span>`
          : '';

        parts.push(`
          <button type="button" class="mv-chip ${isActive ? 'active' : inPath ? 'in-path' : ''} ${
            cls ? `cls-border-${cls}` : ''
          }" data-node-id="${cur.id}">
            ${numPrefix}<span class="mv-san">${escapeHtml(cur.san)}</span>${badge}
          </button>
        `);

        const parentSiblings = cur.parentId
          ? findNodeById(this.currentGame.rootChildren, cur.parentId)?.children ?? []
          : this.currentGame.rootChildren;

        if (parentSiblings[0]?.id === cur.id && parentSiblings.length > 1) {
          for (let v = 1; v < parentSiblings.length; v++) {
            parts.push(
              `<div class="variation-block">(${renderBranchHtml([parentSiblings[v]], true)})</div>`
            );
            forceNumber = true;
          }
        } else {
          forceNumber = false;
        }

        cur = cur.children[0];
      }

      return isVariation ? parts.join(' ') : parts.join('');
    };

    const moveDetailCard = this.renderSelectedMoveCard(activeNode);

    this.tabContentEl.innerHTML = `
      ${moveDetailCard}
      <div class="moves-tree-card">
        <div class="section-label">Interactive Move Tree &amp; Variations</div>
        <div class="moves-grid">
          ${
            this.currentGame.rootChildren.length > 0
              ? renderBranchHtml(this.currentGame.rootChildren)
              : '<div class="empty-hint">Play moves on the board or import a PGN to begin.</div>'
          }
        </div>
      </div>
    `;

    this.tabContentEl.querySelectorAll<HTMLButtonElement>('.mv-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.selectNode(btn.dataset.nodeId ?? null);
      });
    });

    this.bindMoveCardActions(activeNode);
  }

  private renderSelectedMoveCard(node: MoveNode | null): string {
    if (!node) {
      return `
        <div class="move-detail-card">
          <div class="detail-row">
            <span>Starting Position</span>
            <span class="muted">${this.currentGame.totalMainlinePlies} mainline plies</span>
          </div>
        </div>
      `;
    }

    const a = node.analysis;
    if (!a) {
      return `
        <div class="move-detail-card">
          <div class="detail-header">
            <div>
              <strong>${node.moveNumber}${node.turn === 'white' ? '.' : '...'} ${escapeHtml(node.san)}</strong>
              <span class="muted"> · Not yet analyzed</span>
            </div>
            <button type="button" class="pill-btn accent" id="btn-explain-this-move" ${
              this.explainingNodeId === node.id ? 'disabled' : ''
            }>
              ${this.explainingNodeId === node.id ? 'Calculating…' : 'Analyze & Explain Move'}
            </button>
          </div>
        </div>
      `;
    }

    const questionable = isQuestionableClassification(a.classification);
    const exp = a.explanation;
    const multiPvList = a.multiPvLines ?? [];
    const historyList = node.analysisHistory ?? [];

    return `
      <div class="move-detail-card cls-card-${a.classification}">
        <div class="detail-header">
          <div class="detail-title-group">
            <span class="cls-pill cls-${a.classification}">${classificationLabel(a.classification)}</span>
            <strong>${node.moveNumber}${node.turn === 'white' ? '.' : '...'} ${escapeHtml(node.san)}</strong>
            ${a.provisional ? '<span class="prov-tag">Provisional</span>' : ''}
            ${a.fromCache ? '<span class="cache-tag">Cached</span>' : ''}
          </div>
          <div class="detail-metrics">
            <span>Acc <strong>${a.accuracy.toFixed(1)}%</strong></span>
            <span>Loss <strong>${(a.expectedLoss * 100).toFixed(1)}%</strong> (${a.centipawnLoss} cp)</span>
          </div>
        </div>

        <div class="detail-subrow">
          <span>Best: <strong>${escapeHtml(a.bestMoveSan)}</strong> (${formatEvalShort(
            a.evalBeforeWhite ?? a.bestEvalWhite
          )})</span>
          <span>After: <strong>${formatEvalShort(
            a.evalAfterWhite ?? a.playedEvalWhite
          )}</strong> · Depth ${a.depth}</span>
        </div>

        ${
          multiPvList.length > 0
            ? `<div class="multipv-mini-list">
                ${multiPvList
                  .slice(0, 3)
                  .map(
                    (l, i) => `
                  <div class="multipv-mini-row">
                    <span class="pv-rank">#${i + 1}</span>
                    <span class="line-score ${l.eval.value >= 0 ? 'pos' : 'neg'}">${escapeHtml(
                      formatEvalShort(l.eval)
                    )}</span>
                    <span class="line-pv">${escapeHtml(l.sanPv.slice(0, 5).join(' '))}</span>
                  </div>`
                  )
                  .join('')}
              </div>`
            : ''
        }

        <div class="explain-action-row">
          <button type="button" class="${questionable ? 'explain-btn' : 'pill-btn accent'}" style="${
            questionable ? '' : 'width: 100%;'
          }" id="btn-explain-this-move" ${this.explainingNodeId === node.id ? 'disabled' : ''}>
            ${
              this.explainingNodeId === node.id
                ? 'Running Stockfish 19 Calculation…'
                : exp
                  ? 'Refresh Engine Explanation'
                  : questionable
                    ? 'Explain This Move'
                    : 'Explain Why Move Is Strong'
            }
          </button>
        </div>

        ${
          historyList.length > 1
            ? `<details class="history-details">
                 <summary>Per-Move Analysis History (${historyList.length} depths)</summary>
                 <div class="history-list">
                   ${historyList
                     .map(
                       (h) => `
                     <div class="history-row">
                       <span>d${h.depth} · MultiPV ${h.multiPv}</span>
                       <span>Best ${escapeHtml(h.bestMoveSan)} (${escapeHtml(
                         formatEvalShort(h.bestEvalWhite)
                       )})</span>
                       <span>${classificationLabel(h.classification)} (${h.accuracy.toFixed(1)}%)</span>
                     </div>`
                     )
                     .join('')}
                 </div>
               </details>`
            : ''
        }

        ${exp ? this.renderExplanationPanel(exp) : ''}
      </div>
    `;
  }

  private renderExplanationPanel(exp: MoveExplanation): string {
    const motifBadges = exp.motifs
      .map(
        (m) =>
          `<span class="motif-pill motif-${m.type}" title="${escapeHtml(m.detail)}">${escapeHtml(
            m.label
          )}</span>`
      )
      .join('');

    return `
      <div class="explanation-box">
        <div class="exp-heading">Stockfish 19 Tactical &amp; Strategic Breakdown (Depth ${exp.depth})</div>
        ${exp.headline ? `<div class="exp-headline">${escapeHtml(exp.headline)}</div>` : ''}
        ${motifBadges ? `<div class="exp-motifs-row">${motifBadges}</div>` : ''}
        <ul class="exp-bullets">
          ${exp.whatWentWrong.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}
        </ul>
        ${
          exp.terminologyDetails && exp.terminologyDetails.length > 0
            ? `<div class="exp-term-section">
                 <div class="exp-subhead">Verified Motifs &amp; Geometry</div>
                 <ul class="exp-bullets muted-list">
                   ${exp.terminologyDetails.map((d) => `<li>${escapeHtml(d)}</li>`).join('')}
                 </ul>
               </div>`
            : ''
        }
        ${
          exp.whyAlternativeWeaker
            ? `<div class="exp-compare-note">${escapeHtml(exp.whyAlternativeWeaker)}</div>`
            : ''
        }
        <div class="exp-line">
          <div class="exp-line-text">${escapeHtml(exp.refutationSummary)}</div>
          ${
            exp.opponentRefutationUci.length > 0
              ? `<button type="button" class="pill-btn danger-outline" id="btn-replay-refutation">
                   Replay Opponent Continuation
                 </button>`
              : ''
          }
        </div>
        <div class="exp-line">
          <div class="exp-line-text">${escapeHtml(exp.bestLineSummary)}</div>
          ${
            exp.bestLineUci.length > 0
              ? `<button type="button" class="pill-btn accent" id="btn-replay-best">
                   Replay Best Line (${escapeHtml(exp.bestMoveSan)})
                 </button>`
              : ''
          }
        </div>
      </div>
    `;
  }

  private bindMoveCardActions(node: MoveNode | null): void {
    if (!node) return;

    this.tabContentEl.querySelector('#btn-explain-this-move')?.addEventListener('click', async () => {
      this.explainingNodeId = node.id;
      this.renderActiveTab();
      try {
        await generateMoveExplanation(this.engine, node);
        const mainline = getMainlineNodes(this.currentGame.rootChildren);
        const target = this.currentGame.analysisTargetDepth || node.analysis?.depth || 15;
        this.currentGame = recalcSummaryMetadata(
          this.currentGame,
          computeGameAccuracySummary(mainline, target)
        );
        await saveGameToDb(this.currentGame);
      } catch (err) {
        this.statusNotice = err instanceof Error ? err.message : 'Explanation failed';
      } finally {
        this.explainingNodeId = null;
        this.syncUiAfterPositionChange();
      }
    });

    this.tabContentEl.querySelector('#btn-replay-refutation')?.addEventListener('click', () => {
      const exp = node.analysis?.explanation;
      if (!exp) return;
      this.startReplaySession(
        `Opponent Line after ${node.san}`,
        exp.startFenAfter,
        exp.opponentRefutationUci,
        exp.opponentRefutationSan
      );
    });

    this.tabContentEl.querySelector('#btn-replay-best')?.addEventListener('click', () => {
      const exp = node.analysis?.explanation;
      if (!exp) return;
      this.startReplaySession(
        `Best Line instead of ${node.san}`,
        exp.startFenBefore,
        exp.bestLineUci,
        exp.bestLineSan
      );
    });
  }

  private startReplaySession(
    title: string,
    startFen: string,
    movesUci: string[],
    movesSan: string[]
  ): void {
    const fens: string[] = [startFen];
    const setup = parseFen(startFen);
    if (setup.isOk) {
      const posRes = Chess.fromSetup(setup.value);
      if (posRes.isOk) {
        const pos = posRes.value;
        for (const uci of movesUci) {
          const m = parseUci(uci);
          if (!m || !pos.isLegal(m)) break;
          makeSanAndPlay(pos, m);
          fens.push(makeFen(pos.toSetup()));
        }
      }
    }

    this.replaySession = {
      title,
      startFen,
      movesUci,
      movesSan,
      stepIndex: Math.min(1, fens.length - 1),
      fens,
    };
    this.syncBoardAndBanner();
  }

  private renderReportTab(): void {
    const mainline = getMainlineNodes(this.currentGame.rootChildren);
    renderReportTabView({
      container: this.tabContentEl,
      game: this.currentGame,
      mainline,
      activeNodeId: this.activeNodeId,
      onJumpToNode: (id) => {
        this.activeTab = 'moves';
        this.tabButtons.forEach((b) => b.classList.toggle('active', b.dataset.tab === 'moves'));
        this.selectNode(id);
      },
    });
  }

  private renderExplorerTab(): void {
    const pathNodes = this.activeNodeId
      ? findPathToNode(this.currentGame.rootChildren, this.activeNodeId)
      : [];
    renderExplorerTabView({
      container: this.tabContentEl,
      initialFen: this.currentGame.initialFen,
      currentFen: this.getActivePositionFen(),
      pathNodes,
      state: this.explorerState,
      onToggleState: (next) => {
        this.explorerState = next;
        this.renderExplorerTab();
      },
      onPlayBookMove: (ev) => {
        this.handleBoardMove(ev);
      },
    });
  }

  private renderPgnTab(): void {
    const cacheStats = sharedAnalysisCache.getStats();

    this.tabContentEl.innerHTML = `
      <div class="pgn-panel">
        <div class="section-label">Import PGN or Starting FEN</div>
        ${this.statusNotice ? `<div class="notice-bar">${escapeHtml(this.statusNotice)}</div>` : ''}
        <div class="pgn-actions-row">
          <label class="pill-btn accent file-label">
            Import .pgn File
            <input type="file" id="pgn-file-input" accept=".pgn,.txt,text/plain,*/*" hidden />
          </label>
          <button type="button" class="pill-btn ghost" id="btn-new-board">Empty Board</button>
          <button type="button" class="pill-btn ghost" id="btn-export-pgn">Copy Analyzed PGN</button>
        </div>

        <textarea
          id="pgn-paste-input"
          class="pgn-textarea"
          rows="4"
          placeholder="Paste PGN text here (single or multi-game PGN supported)..."
        ></textarea>
        <div class="pgn-actions-row">
          <button type="button" class="pill-btn gold" id="btn-import-pasted-pgn">Load Pasted PGN</button>
        </div>

        <div class="fen-import-box">
          <input
            type="text"
            id="fen-import-input"
            class="ashlok-input"
            placeholder="Paste custom FEN position (e.g. rnbqkbnr/pppppppp/...)"
          />
          <button type="button" class="pill-btn accent" id="btn-import-fen">Load FEN</button>
        </div>

        <div class="online-import-card">
          <div class="section-label">Optional Online Import (Lichess / Chess.com)</div>
          <div class="online-import-row">
            <select id="online-source-select" class="ashlok-select compact">
              <option value="lichess">Lichess</option>
              <option value="chess.com">Chess.com</option>
            </select>
            <input
              type="text"
              id="online-username-input"
              class="ashlok-input"
              placeholder="Username or Lichess game URL"
            />
            <button type="button" class="pill-btn gold" id="btn-fetch-online" ${
              this.onlineImportLoading ? 'disabled' : ''
            }>
              ${this.onlineImportLoading ? 'Fetching…' : 'Fetch'}
            </button>
          </div>
          ${
            this.onlineSearchResults.length > 0
              ? `<div class="online-results-list">
                  ${this.onlineSearchResults
                    .map(
                      (g, idx) => `
                    <button type="button" class="online-game-row" data-online-idx="${idx}">
                      <div class="saved-game-title">${escapeHtml(g.white)} vs ${escapeHtml(g.black)}</div>
                      <div class="saved-game-sub">${escapeHtml(g.source.toUpperCase())} · ${escapeHtml(
                        g.timeClass ?? 'game'
                      )} · ${escapeHtml(g.result)} · ${escapeHtml(g.date)}</div>
                    </button>`
                    )
                    .join('')}
                </div>`
              : `<div class="fixed-spec-note">Offline analysis requires no connection. Online import activates only when tapped.</div>`
          }
        </div>

        <div class="cache-status-row">
          <span>Engine Position Cache: <strong>${cacheStats.size}</strong> positions (${cacheStats.hits} hits)</span>
          <button type="button" class="pill-btn ghost" id="btn-clear-cache">Clear Cache</button>
        </div>

        <div class="section-label" style="margin-top: 12px;">Saved Offline Games (${this.savedGames.length})</div>
        <div class="saved-games-list">
          ${this.savedGames
            .map((g) => {
              const isCurrent = g.id === this.currentGame.id;
              const acc = g.accuracySummary ? `${g.accuracySummary.overall.toFixed(1)}%` : 'Unanalyzed';
              return `
                <div class="saved-game-item ${isCurrent ? 'current' : ''}">
                  <div class="saved-game-meta" data-load-id="${g.id}">
                    <div class="saved-game-title">${escapeHtml(g.title)}</div>
                    <div class="saved-game-sub">
                      ${escapeHtml(g.date)} · ${g.totalMainlinePlies} plies · ${g.analysisCompletedPlies}/${g.totalMainlinePlies} analyzed · ${acc}
                    </div>
                  </div>
                  <div class="saved-game-btns">
                    <button type="button" class="pill-btn ghost" data-load-id="${g.id}">Open</button>
                    <button type="button" class="pill-btn danger-outline" data-delete-id="${g.id}">Del</button>
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>
      </div>
    `;

    const fileInput = this.tabContentEl.querySelector<HTMLInputElement>('#pgn-file-input');
    fileInput?.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      const text = await file.text();
      await this.handlePgnImport(text);
    });

    this.tabContentEl.querySelector('#btn-import-pasted-pgn')?.addEventListener('click', async () => {
      const textarea = this.tabContentEl.querySelector<HTMLTextAreaElement>('#pgn-paste-input');
      if (!textarea?.value.trim()) {
        this.statusNotice = 'Paste PGN text first.';
        this.renderActiveTab();
        return;
      }
      await this.handlePgnImport(textarea.value);
    });

    this.tabContentEl.querySelector('#btn-import-fen')?.addEventListener('click', async () => {
      const input = this.tabContentEl.querySelector<HTMLInputElement>('#fen-import-input');
      if (!input?.value.trim()) {
        this.statusNotice = 'Enter a FEN string first.';
        this.renderActiveTab();
        return;
      }
      try {
        const fenGame = importFenText(input.value);
        this.statusNotice = 'FEN position loaded.';
        await this.loadExternalGame(fenGame);
      } catch (err) {
        this.statusNotice = err instanceof Error ? err.message : 'Invalid FEN.';
        this.renderActiveTab();
      }
    });

    this.tabContentEl.querySelector('#btn-fetch-online')?.addEventListener('click', async () => {
      const source =
        (this.tabContentEl.querySelector<HTMLSelectElement>('#online-source-select')?.value as
          | 'lichess'
          | 'chess.com') ?? 'lichess';
      const query =
        this.tabContentEl.querySelector<HTMLInputElement>('#online-username-input')?.value ?? '';
      this.onlineImportLoading = true;
      this.renderActiveTab();
      try {
        const list =
          source === 'lichess' ? await fetchLichessGames(query) : await fetchChessComGames(query);
        this.onlineSearchResults = list;
        this.statusNotice = `Fetched ${list.length} game(s) from ${source}. Tap one to open offline.`;
      } catch (err) {
        this.statusNotice = `Online import unavailable: ${
          err instanceof Error ? err.message : 'network error'
        }`;
      } finally {
        this.onlineImportLoading = false;
        this.renderActiveTab();
      }
    });

    this.tabContentEl.querySelectorAll<HTMLButtonElement>('[data-online-idx]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const idx = Number(btn.dataset.onlineIdx ?? '-1');
        const picked = this.onlineSearchResults[idx];
        if (!picked) return;
        try {
          const stored = convertOnlineGameToStoredGame(picked);
          this.statusNotice = `Imported "${stored.title}" offline.`;
          await this.loadExternalGame(stored);
        } catch (err) {
          this.statusNotice = err instanceof Error ? err.message : 'Failed to parse online game.';
          this.renderActiveTab();
        }
      });
    });

    this.tabContentEl.querySelector('#btn-clear-cache')?.addEventListener('click', async () => {
      await sharedAnalysisCache.clear();
      this.statusNotice = 'Engine position analysis cache cleared.';
      this.renderActiveTab();
    });

    this.tabContentEl.querySelector('#btn-new-board')?.addEventListener('click', async () => {
      const blank: StoredGame = {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        title: 'Analysis Board',
        white: 'White',
        black: 'Black',
        event: 'Free Analysis',
        date: new Date().toISOString().slice(0, 10),
        result: '*',
        pgn: '*',
        initialFen: INITIAL_FEN,
        rootChildren: [],
        analysisTargetDepth: 0,
        analysisCompletedPlies: 0,
        totalMainlinePlies: 0,
        updatedAt: Date.now(),
      };
      await this.loadExternalGame(blank);
    });

    this.tabContentEl.querySelector('#btn-export-pgn')?.addEventListener('click', async () => {
      const pgn = exportGameToPgn(this.currentGame);
      try {
        await navigator.clipboard.writeText(pgn);
        this.statusNotice = 'Analyzed PGN copied to clipboard.';
      } catch {
        const textarea = this.tabContentEl.querySelector<HTMLTextAreaElement>('#pgn-paste-input');
        if (textarea) textarea.value = pgn;
        this.statusNotice = 'PGN placed in text box below.';
      }
      this.renderActiveTab();
    });

    this.tabContentEl.querySelectorAll<HTMLElement>('[data-load-id]').forEach((el) => {
      el.addEventListener('click', async () => {
        const id = el.dataset.loadId;
        const found = this.savedGames.find((g) => g.id === id);
        if (found) {
          await this.loadExternalGame(found);
        }
      });
    });

    this.tabContentEl.querySelectorAll<HTMLButtonElement>('[data-delete-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.deleteId;
        if (!id) return;
        await deleteGameFromDb(id);
        this.savedGames = await loadAllGamesFromDb();
        if (this.savedGames.length === 0) {
          const sample = createSampleMasterGame();
          await saveGameToDb(sample);
          this.savedGames = [sample];
        }
        if (this.currentGame.id === id) {
          this.currentGame = this.savedGames[0];
          this.activeNodeId = null;
        }
        this.syncUiAfterPositionChange();
      });
    });
  }

  private async handlePgnImport(rawPgn: string): Promise<void> {
    try {
      const games = importPgnText(rawPgn);
      if (games.length === 0) {
        this.statusNotice = 'No valid chess games found in PGN.';
        this.renderActiveTab();
        return;
      }
      for (const g of games) {
        await saveGameToDb(g);
      }
      this.statusNotice =
        games.length > 1 ? `Imported ${games.length} games offline.` : 'Game imported.';
      await this.loadExternalGame(games[0]);
    } catch (err) {
      this.statusNotice = `PGN parse error: ${err instanceof Error ? err.message : 'invalid PGN'}`;
      this.renderActiveTab();
    }
  }
}
