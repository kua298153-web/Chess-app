import { Chess } from 'chessops/chess';
import { parseFen } from 'chessops/fen';
import type { Role } from 'chessops/types';

export interface CapturedSummary {
  /** Black pieces captured by White, sorted Q, R, B, N, P */
  capturedByWhite: Role[];
  /** White pieces captured by Black, sorted Q, R, B, N, P */
  capturedByBlack: Role[];
  /** Net centipawn/point imbalance from White's perspective (+ = White ahead) */
  whiteAdvantage: number;
}

const STARTING_COUNTS: Record<Exclude<Role, 'king'>, number> = {
  queen: 1,
  rook: 2,
  bishop: 2,
  knight: 2,
  pawn: 8,
};

const DISPLAY_ORDER: Array<Exclude<Role, 'king'>> = [
  'queen',
  'rook',
  'bishop',
  'knight',
  'pawn',
];

const PIECE_POINTS: Record<Role, number> = {
  pawn: 1,
  knight: 3,
  bishop: 3,
  rook: 5,
  queen: 9,
  king: 0,
};

const WHITE_GLYPHS: Record<Exclude<Role, 'king'>, string> = {
  queen: '♕',
  rook: '♖',
  bishop: '♗',
  knight: '♘',
  pawn: '♙',
};

const BLACK_GLYPHS: Record<Exclude<Role, 'king'>, string> = {
  queen: '♛',
  rook: '♜',
  bishop: '♝',
  knight: '♞',
  pawn: '♟',
};

export function computeMaterialFromFen(fen: string): CapturedSummary {
  const empty: CapturedSummary = {
    capturedByWhite: [],
    capturedByBlack: [],
    whiteAdvantage: 0,
  };

  const setup = parseFen(fen);
  if (setup.isErr) return empty;
  const posRes = Chess.fromSetup(setup.value);
  if (posRes.isErr) return empty;
  const board = posRes.value.board;

  const whiteRemaining: Record<Exclude<Role, 'king'>, number> = {
    queen: 0,
    rook: 0,
    bishop: 0,
    knight: 0,
    pawn: 0,
  };
  const blackRemaining: Record<Exclude<Role, 'king'>, number> = {
    queen: 0,
    rook: 0,
    bishop: 0,
    knight: 0,
    pawn: 0,
  };

  let whiteMaterial = 0;
  let blackMaterial = 0;

  for (const [, piece] of board) {
    const pts = PIECE_POINTS[piece.role] ?? 0;
    if (piece.color === 'white') {
      whiteMaterial += pts;
      if (piece.role !== 'king') whiteRemaining[piece.role]++;
    } else {
      blackMaterial += pts;
      if (piece.role !== 'king') blackRemaining[piece.role]++;
    }
  }

  const capturedByWhite: Role[] = [];
  const capturedByBlack: Role[] = [];

  for (const role of DISPLAY_ORDER) {
    const blackMissing = Math.max(0, STARTING_COUNTS[role] - blackRemaining[role]);
    for (let i = 0; i < blackMissing; i++) capturedByWhite.push(role);

    const whiteMissing = Math.max(0, STARTING_COUNTS[role] - whiteRemaining[role]);
    for (let i = 0; i < whiteMissing; i++) capturedByBlack.push(role);
  }

  return {
    capturedByWhite,
    capturedByBlack,
    whiteAdvantage: whiteMaterial - blackMaterial,
  };
}

/**
 * Renders captured pieces & advantage for one side's player strip (top or bottom of board).
 */
export function renderCapturedStripHtml(
  fen: string,
  side: 'white' | 'black'
): string {
  const mat = computeMaterialFromFen(fen);
  const captured = side === 'white' ? mat.capturedByWhite : mat.capturedByBlack;
  const glyphMap = side === 'white' ? BLACK_GLYPHS : WHITE_GLYPHS;

  const piecesHtml = captured
    .map((role) =>
      role === 'king'
        ? ''
        : `<span class="cap-piece" title="Captured ${role}">${glyphMap[role]}</span>`
    )
    .join('');

  const adv = side === 'white' ? mat.whiteAdvantage : -mat.whiteAdvantage;
  const advHtml = adv > 0 ? `<span class="mat-adv">+${adv}</span>` : '';

  if (!piecesHtml && !advHtml) {
    return '<span class="cap-none">—</span>';
  }
  return `${piecesHtml}${advHtml}`;
}
