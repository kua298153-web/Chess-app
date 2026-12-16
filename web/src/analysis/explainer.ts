import { Chess } from 'chessops/chess';
import { parseFen } from 'chessops/fen';
import { makeSanAndPlay } from 'chessops/san';
import { parseUci } from 'chessops/util';
import type { EngineLine, MoveExplanation, MoveNode } from '../types/chess.ts';
import { formatEvalShort } from '../engine/uciParser.ts';

const PIECE_NAMES: Record<string, string> = {
  pawn: 'pawn',
  knight: 'knight',
  bishop: 'bishop',
  rook: 'rook',
  queen: 'queen',
  king: 'king',
};

const PIECE_WORTH: Record<string, number> = {
  pawn: 1,
  knight: 3,
  bishop: 3,
  rook: 5,
  queen: 9,
  king: 100,
};

interface PvTacticalFacts {
  sanMoves: string[];
  captures: string[];
  checksCount: number;
  deliversMate: boolean;
  promotions: string[];
  netMaterialSwingForFirstMover: number;
}

function inspectPvTactics(startFen: string, pvUci: string[], maxPlies = 6): PvTacticalFacts {
  const setupRes = parseFen(startFen);
  if (setupRes.isErr) {
    return {
      sanMoves: [],
      captures: [],
      checksCount: 0,
      deliversMate: false,
      promotions: [],
      netMaterialSwingForFirstMover: 0,
    };
  }
  const posRes = Chess.fromSetup(setupRes.value);
  if (posRes.isErr) {
    return {
      sanMoves: [],
      captures: [],
      checksCount: 0,
      deliversMate: false,
      promotions: [],
      netMaterialSwingForFirstMover: 0,
    };
  }

  const pos = posRes.value;
  const firstMover = pos.turn;
  const sanMoves: string[] = [];
  const captures: string[] = [];
  const promotions: string[] = [];
  let checksCount = 0;
  let deliversMate = false;
  let swing = 0;

  for (let i = 0; i < Math.min(pvUci.length, maxPlies); i++) {
    const move = parseUci(pvUci[i]);
    if (!move || !pos.isLegal(move)) break;
    const mover = pos.turn;

    if ('to' in move) {
      const victim = pos.board.get(move.to);
      if (victim) {
        const worth = PIECE_WORTH[victim.role] ?? 0;
        swing += mover === firstMover ? worth : -worth;
        if (worth >= 1) {
          captures.push(`${PIECE_NAMES[victim.role]}`);
        }
      }
      if ('promotion' in move && move.promotion) {
        promotions.push(PIECE_NAMES[move.promotion] ?? move.promotion);
        const promoBonus = (PIECE_WORTH[move.promotion] ?? 0) - 1;
        swing += mover === firstMover ? promoBonus : -promoBonus;
      }
    }

    const san = makeSanAndPlay(pos, move);
    sanMoves.push(san);
    if (pos.isCheck()) checksCount++;
    if (pos.isCheckmate()) {
      deliversMate = true;
      break;
    }
  }

  return {
    sanMoves,
    captures,
    checksCount,
    deliversMate,
    promotions,
    netMaterialSwingForFirstMover: swing,
  };
}

/**
 * Generates an objective, non-fabricated explanation grounded strictly
 * in real Stockfish PV calculations and legal Chessops board state inspection.
 */
export function buildEngineGroundedExplanation(params: {
  node: MoveNode;
  bestLineBefore: EngineLine;
  refutationLineAfter: EngineLine | null;
}): MoveExplanation {
  const { node, bestLineBefore, refutationLineAfter } = params;
  const analysis = node.analysis!;

  const bestFacts = inspectPvTactics(node.fenBefore, bestLineBefore.pv, 6);
  const refFacts = refutationLineAfter
    ? inspectPvTactics(node.fenAfter, refutationLineAfter.pv, 6)
    : null;

  const whatWentWrong: string[] = [];

  const lossPct = Math.round(analysis.expectedLoss * 1000) / 10;
  whatWentWrong.push(
    `${node.san} loses ${lossPct.toFixed(1)}% expected score (${analysis.centipawnLoss} cp) compared to ${analysis.bestMoveSan}.`
  );

  // Check if the played position puts the king in check / leaves material hanging / allows mate
  if (refutationLineAfter) {
    const refEval = refutationLineAfter.eval;
    const opponentHasMate =
      refEval.type === 'mate' &&
      ((node.turn === 'white' && refEval.value < 0) ||
        (node.turn === 'black' && refEval.value > 0));

    if (opponentHasMate) {
      whatWentWrong.push(
        `Allows forced checkmate in ${Math.abs(refEval.value)} moves starting with ${refFacts?.sanMoves[0] ?? refutationLineAfter.pv[0]}.`
      );
    } else if (refFacts && refFacts.netMaterialSwingForFirstMover >= 1) {
      whatWentWrong.push(
        `Opponent's engine refutation (${refFacts.sanMoves.slice(0, 4).join(' ')}) wins material (+${refFacts.netMaterialSwingForFirstMover} pts net in the PV).`
      );
    } else if (refFacts && refFacts.checksCount > 0) {
      whatWentWrong.push(
        `Concedes initiative with ${refFacts.checksCount} forcing check${refFacts.checksCount > 1 ? 's' : ''} in the opponent's best reply (${refFacts.sanMoves.slice(0, 3).join(' ')}).`
      );
    } else {
      whatWentWrong.push(
        `Best opponent continuation shifts evaluation to ${formatEvalShort(refEval)} after ${refFacts?.sanMoves.slice(0, 3).join(' ') ?? ''}.`
      );
    }
  }

  // What best move accomplished
  if (bestFacts.deliversMate) {
    whatWentWrong.push(`Missed a forced mate beginning with ${analysis.bestMoveSan}.`);
  } else if (bestFacts.netMaterialSwingForFirstMover >= 1) {
    whatWentWrong.push(
      `Playing ${analysis.bestMoveSan} wins material (+${bestFacts.netMaterialSwingForFirstMover} pts) along ${bestFacts.sanMoves.slice(0, 4).join(' ')}.`
    );
  } else if (bestFacts.promotions.length > 0) {
    whatWentWrong.push(
      `${analysis.bestMoveSan} supports pawn promotion (${bestFacts.promotions[0]}) in the engine line.`
    );
  }

  const refutationSan = refFacts?.sanMoves ?? refutationLineAfter?.sanPv ?? [];
  const refutationUci = refutationLineAfter?.pv.slice(0, 6) ?? [];

  const bestSan = bestFacts.sanMoves.length > 0 ? bestFacts.sanMoves : bestLineBefore.sanPv;
  const bestUci = bestLineBefore.pv.slice(0, 6);

  const refutationSummary = refutationLineAfter
    ? `Opponent reply (${formatEvalShort(refutationLineAfter.eval)} at d${refutationLineAfter.depth}): ${refutationSan.join(' ')}`
    : 'Position is terminal after played move.';

  const bestLineSummary = `Best alternative (${formatEvalShort(bestLineBefore.eval)} at d${bestLineBefore.depth}): ${bestSan.join(' ')}`;

  return {
    depth: Math.max(bestLineBefore.depth, refutationLineAfter?.depth ?? 0),
    bestMoveSan: analysis.bestMoveSan,
    bestMoveUci: analysis.bestMoveUci,
    playedMoveSan: node.san,
    playedMoveUci: node.uci,
    whatWentWrong,
    opponentRefutationUci: refutationUci,
    opponentRefutationSan: refutationSan,
    bestLineUci: bestUci,
    bestLineSan: bestSan,
    refutationSummary,
    bestLineSummary,
    startFenBefore: node.fenBefore,
    startFenAfter: node.fenAfter,
  };
}
