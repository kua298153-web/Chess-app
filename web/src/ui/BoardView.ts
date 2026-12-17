import { Chessground } from '@lichess-org/chessground';
import type { Api } from '@lichess-org/chessground/api';
import type { DrawShape } from '@lichess-org/chessground/draw';
import type { Key } from '@lichess-org/chessground/types';
import { Chess } from 'chessops/chess';
import { chessgroundDests } from 'chessops/compat';
import { parseFen, makeFen, INITIAL_FEN } from 'chessops/fen';
import { makeSanAndPlay } from 'chessops/san';
import { makeUci, parseSquare, parseUci } from 'chessops/util';
import { preferencesStore, type UserPreferences } from '../storage/preferences.ts';
import type { Side } from '../types/chess.ts';

export interface BoardMoveEvent {
  uci: string;
  san: string;
  fenBefore: string;
  fenAfter: string;
}

export type DrawBrush = 'green' | 'red' | 'blue' | 'yellow';

export interface BoardArrow {
  from: string;
  to?: string;
  brush: DrawBrush;
}

export class BoardView {
  private container: HTMLElement;
  private cg: Api;
  private currentFen = INITIAL_FEN;
  private orientation: Side = 'white';
  private interactiveColor: Side | 'both' | 'none' = 'both';
  private onMoveCallback?: (ev: BoardMoveEvent) => void;
  private promoOverlay: HTMLDivElement;
  private pendingPromotion: {
    orig: Key;
    dest: Key;
    color: Side;
  } | null = null;
  private annotationBrush: DrawBrush | null = null;
  private touchAnnotateOrig: Key | null = null;
  private userShapes: DrawShape[] = [];
  private autoShapes: DrawShape[] = [];
  private unsubscribePrefs?: () => void;

  constructor(container: HTMLElement, onMove?: (ev: BoardMoveEvent) => void) {
    this.container = container;
    this.onMoveCallback = onMove;

    const boardEl = document.createElement('div');
    boardEl.className = 'ashlok-cg-board';
    container.appendChild(boardEl);

    this.promoOverlay = document.createElement('div');
    this.promoOverlay.className = 'promo-overlay hidden';
    container.appendChild(this.promoOverlay);

    const prefs = preferencesStore.get();
    this.applyThemeClasses(prefs);

    this.cg = Chessground(boardEl, {
      fen: INITIAL_FEN,
      orientation: 'white',
      coordinates: prefs.showCoordinates,
      animation: { enabled: true, duration: 200 },
      movable: {
        free: false,
        color: 'both',
        showDests: true,
        events: {
          after: (orig, dest) => this.handleUserMove(orig, dest),
        },
      },
      draggable: {
        enabled: true,
        showGhost: true,
      },
      selectable: {
        enabled: true,
      },
      highlight: {
        lastMove: true,
        check: true,
      },
      drawable: {
        enabled: true,
        visible: true,
        eraseOnMovablePieceClick: false,
        onChange: (shapes) => {
          this.userShapes = shapes;
        },
      },
    });

    // Touch-friendly annotation brush support (tap two squares for arrow, double-tap square for circle)
    boardEl.addEventListener('pointerdown', (ev) => {
      if (!this.annotationBrush) return;
      const key = this.cg.getKeyAtDomPos([ev.clientX, ev.clientY]);
      if (!key) return;
      ev.stopPropagation();
      ev.preventDefault();
      this.touchAnnotateOrig = key;
    }, true);

    boardEl.addEventListener('pointerup', (ev) => {
      if (!this.annotationBrush || !this.touchAnnotateOrig) return;
      const destKey = this.cg.getKeyAtDomPos([ev.clientX, ev.clientY]);
      const origKey = this.touchAnnotateOrig;
      this.touchAnnotateOrig = null;
      if (!destKey) return;
      ev.stopPropagation();
      ev.preventDefault();

      const brush = this.annotationBrush;
      const targetDest = origKey === destKey ? undefined : destKey;
      const idx = this.userShapes.findIndex(
        (s) => s.orig === origKey && s.dest === targetDest && s.brush === brush
      );
      if (idx >= 0) {
        this.userShapes.splice(idx, 1);
      } else {
        this.userShapes.push({ orig: origKey, dest: targetDest, brush });
      }
      this.cg.setShapes(this.userShapes);
    }, true);

    this.unsubscribePrefs = preferencesStore.subscribe((nextPrefs) => {
      this.applyThemeClasses(nextPrefs);
      this.cg.set({ coordinates: nextPrefs.showCoordinates });
    });
  }

  private applyThemeClasses(prefs: UserPreferences): void {
    const preserved = Array.from(this.container.classList).filter(
      (c) => !c.startsWith('board-theme-') && !c.startsWith('piece-theme-')
    );
    this.container.className = [
      ...preserved,
      `board-theme-${prefs.boardTheme}`,
      `piece-theme-${prefs.pieceTheme}`,
    ].join(' ');
  }

  setAnnotationBrush(brush: DrawBrush | null): void {
    this.annotationBrush = brush;
    this.touchAnnotateOrig = null;
    this.container.classList.toggle('annotation-mode', brush !== null);
  }

  getAnnotationBrush(): DrawBrush | null {
    return this.annotationBrush;
  }

  clearDrawings(): void {
    this.userShapes = [];
    this.cg.setShapes([]);
  }

  setPosition(params: {
    fen: string;
    lastMoveUci?: string;
    interactiveColor?: Side | 'both' | 'none';
    orientation?: Side;
    arrows?: BoardArrow[];
  }): void {
    const positionChanged = params.fen !== this.currentFen;
    this.currentFen = params.fen;
    if (params.orientation) this.orientation = params.orientation;
    if (params.interactiveColor !== undefined) {
      this.interactiveColor = params.interactiveColor;
    }
    this.hidePromotionPicker();

    const setup = parseFen(params.fen);
    if (setup.isErr) return;
    const posRes = Chess.fromSetup(setup.value);
    if (posRes.isErr) return;
    const pos = posRes.value;

    const dests =
      this.interactiveColor === 'none'
        ? new Map()
        : chessgroundDests(pos);

    const movableColor =
      this.interactiveColor === 'none'
        ? undefined
        : this.interactiveColor === 'both'
          ? pos.turn
          : this.interactiveColor === pos.turn
            ? pos.turn
            : undefined;

    let lastMove: [Key, Key] | undefined;
    if (params.lastMoveUci && params.lastMoveUci.length >= 4) {
      lastMove = [
        params.lastMoveUci.slice(0, 2) as Key,
        params.lastMoveUci.slice(2, 4) as Key,
      ];
    }

    this.autoShapes = (params.arrows ?? []).map((a) => ({
      orig: a.from as Key,
      dest: a.to ? (a.to as Key) : undefined,
      brush: a.brush,
    }));

    if (positionChanged) {
      this.userShapes = [];
      this.cg.setShapes([]);
    }

    this.cg.set({
      fen: params.fen,
      orientation: this.orientation,
      turnColor: pos.turn,
      check: pos.isCheck(),
      lastMove,
      movable: {
        color: movableColor,
        dests,
        showDests: true,
      },
    });

    this.cg.setAutoShapes(this.autoShapes);
  }

  setArrows(arrows: BoardArrow[]): void {
    this.autoShapes = arrows.map((a) => ({
      orig: a.from as Key,
      dest: a.to ? (a.to as Key) : undefined,
      brush: a.brush,
    }));
    this.cg.setAutoShapes(this.autoShapes);
  }

  flip(): Side {
    this.orientation = this.orientation === 'white' ? 'black' : 'white';
    this.cg.set({ orientation: this.orientation });
    return this.orientation;
  }

  getOrientation(): Side {
    return this.orientation;
  }

  redraw(): void {
    this.cg.redrawAll();
  }

  private handleUserMove(orig: Key, dest: Key): void {
    const setup = parseFen(this.currentFen);
    if (setup.isErr) return;
    const posRes = Chess.fromSetup(setup.value);
    if (posRes.isErr) return;
    const pos = posRes.value;

    const origSq = parseSquare(orig);
    const destSq = parseSquare(dest);
    if (origSq === undefined || destSq === undefined) return;

    const piece = pos.board.get(origSq);
    const isPromotion =
      piece?.role === 'pawn' &&
      ((piece.color === 'white' && dest.endsWith('8')) ||
        (piece.color === 'black' && dest.endsWith('1')));

    if (isPromotion) {
      const testPromo = parseUci(`${orig}${dest}q`);
      if (testPromo && pos.isLegal(testPromo)) {
        this.pendingPromotion = { orig, dest, color: pos.turn };
        this.showPromotionPicker(pos.turn);
        return;
      }
    }

    let moveUci = `${orig}${dest}`;
    let move = parseUci(moveUci);
    if ((!move || !pos.isLegal(move)) && piece?.role === 'king') {
      if (orig === 'e1' && dest === 'g1') moveUci = 'e1h1';
      else if (orig === 'e1' && dest === 'c1') moveUci = 'e1a1';
      else if (orig === 'e8' && dest === 'g8') moveUci = 'e8h8';
      else if (orig === 'e8' && dest === 'c8') moveUci = 'e8a8';
      move = parseUci(moveUci);
    }

    if (!move || !pos.isLegal(move)) {
      this.setPosition({ fen: this.currentFen });
      return;
    }

    this.commitMove(pos, move);
  }

  private commitMove(pos: Chess, move: NonNullable<ReturnType<typeof parseUci>>): void {
    const fenBefore = this.currentFen;
    const rawUci = makeUci(move);
    let normalizedUci = rawUci;
    const piece = 'from' in move ? pos.board.get(move.from) : undefined;
    if (piece?.role === 'king') {
      if (rawUci === 'e1h1') normalizedUci = 'e1g1';
      else if (rawUci === 'e1a1') normalizedUci = 'e1c1';
      else if (rawUci === 'e8h8') normalizedUci = 'e8g8';
      else if (rawUci === 'e8a8') normalizedUci = 'e8c8';
    }

    const san = makeSanAndPlay(pos, move);
    const fenAfter = makeFen(pos.toSetup());
    this.currentFen = fenAfter;
    this.onMoveCallback?.({ uci: normalizedUci, san, fenBefore, fenAfter });
  }

  private showPromotionPicker(color: Side): void {
    const roles: Array<{ code: 'q' | 'r' | 'b' | 'n'; symbol: string; label: string }> = [
      { code: 'q', symbol: color === 'white' ? '♕' : '♛', label: 'Queen' },
      { code: 'r', symbol: color === 'white' ? '♖' : '♜', label: 'Rook' },
      { code: 'b', symbol: color === 'white' ? '♗' : '♝', label: 'Bishop' },
      { code: 'n', symbol: color === 'white' ? '♘' : '♞', label: 'Knight' },
    ];

    this.promoOverlay.innerHTML = `
      <div class="promo-card">
        <div class="promo-title">Promote Pawn</div>
        <div class="promo-choices">
          ${roles
            .map(
              (r) =>
                `<button type="button" class="promo-btn" data-role="${r.code}" aria-label="Promote to ${r.label}">
                  <span class="promo-glyph">${r.symbol}</span>
                  <span class="promo-label">${r.label}</span>
                </button>`
            )
            .join('')}
        </div>
        <button type="button" class="promo-cancel">Cancel</button>
      </div>
    `;
    this.promoOverlay.classList.remove('hidden');

    this.promoOverlay.querySelectorAll<HTMLButtonElement>('.promo-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const role = btn.dataset.role as 'q' | 'r' | 'b' | 'n';
        const pending = this.pendingPromotion;
        this.hidePromotionPicker();
        if (!pending) return;

        const setup = parseFen(this.currentFen);
        if (setup.isErr) return;
        const posRes = Chess.fromSetup(setup.value);
        if (posRes.isErr) return;
        const pos = posRes.value;
        const uci = `${pending.orig}${pending.dest}${role}`;
        const move = parseUci(uci);
        if (move && pos.isLegal(move)) {
          this.commitMove(pos, move);
        } else {
          this.setPosition({ fen: this.currentFen });
        }
      });
    });

    this.promoOverlay.querySelector('.promo-cancel')?.addEventListener('click', () => {
      this.hidePromotionPicker();
      this.setPosition({ fen: this.currentFen });
    });
  }

  private hidePromotionPicker(): void {
    this.pendingPromotion = null;
    this.promoOverlay.classList.add('hidden');
    this.promoOverlay.innerHTML = '';
  }

  destroy(): void {
    this.unsubscribePrefs?.();
    this.cg.destroy();
  }
}
