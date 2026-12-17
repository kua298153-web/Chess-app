import { Chess } from 'chessops/chess';
import { parseFen } from 'chessops/fen';
import { parseUci } from 'chessops/util';
import type {
  EngineEval,
  EngineLine,
  GameAccuracySummary,
  MoveAnalysis,
  MoveClassification,
  MoveNode,
  Side,
  WdlTriple,
} from '../types/chess.ts';
import {
  evalToCentipawnsForMover,
  evalToFallbackWdlMover,
} from '../engine/uciParser.ts';

const PIECE_VALUES: Record<string, number> = {
  pawn: 1,
  knight: 3,
  bishop: 3,
  rook: 5,
  queen: 9,
  king: 0,
};

export function expectedScoreFromWdl(wdl: WdlTriple): number {
  const total = wdl.win + wdl.draw + wdl.loss;
  if (total <= 0) return 0.5;
  return (wdl.win + 0.5 * wdl.draw) / total;
}

/**
 * ASHLOK ACCURACY SCORE (0-100%):
 * Move Accuracy = 100 * (1 - expected-score loss)
 * where expected score = (win + 0.5 * draw) from the mover's perspective.
 */
export function computeMoveAccuracy(expectedBest: number, expectedPlayed: number): {
  expectedLoss: number;
  accuracy: number;
} {
  const expectedLoss = Math.max(0, expectedBest - expectedPlayed);
  const raw = 100 * (1 - expectedLoss);
  const accuracy = Math.max(0, Math.min(100, Math.round(raw * 10) / 10));
  return { expectedLoss, accuracy };
}

function getMaterialBalanceForSide(fen: string, side: Side): number {
  const setupRes = parseFen(fen);
  if (setupRes.isErr) return 0;
  const posRes = Chess.fromSetup(setupRes.value);
  if (posRes.isErr) return 0;
  const board = posRes.value.board;
  let score = 0;
  for (const [sq, piece] of board) {
    void sq;
    const val = PIECE_VALUES[piece.role] ?? 0;
    score += piece.color === side ? val : -val;
  }
  return score;
}

function isObjectivelyBrilliantSacrifice(params: {
  fenBefore: string;
  fenAfter: string;
  mover: Side;
  playedUci: string;
  bestMoveUci: string;
  expectedBest: number;
  expectedLoss: number;
  secondBestExpected?: number;
}): boolean {
  const {
    fenBefore,
    fenAfter,
    mover,
    playedUci,
    bestMoveUci,
    expectedBest,
    expectedLoss,
    secondBestExpected,
  } = params;

  // Must be best or near-best move
  if (playedUci !== bestMoveUci && expectedLoss > 0.015) return false;
  // Don't award Brilliant in already completely winning trivial positions
  if (expectedBest >= 0.90) return false;
  // Needs clear separation from second-best alternative when MultiPV is available
  if (secondBestExpected !== undefined && expectedBest - secondBestExpected < 0.07) {
    return false;
  }

  // Check whether the move sacrifices material or places a non-pawn piece onto an attacked square
  // without winning immediately on the capture itself
  const matBefore = getMaterialBalanceForSide(fenBefore, mover);
  const matAfter = getMaterialBalanceForSide(fenAfter, mover);
  if (matAfter < matBefore) {
    // Immediate material sacrifice that maintains or improves eval!
    return true;
  }

  const setupAfter = parseFen(fenAfter);
  const move = parseUci(playedUci);
  if (setupAfter.isOk && move && 'to' in move) {
    const posAfter = Chess.fromSetup(setupAfter.value);
    if (posAfter.isOk) {
      const pos = posAfter.value;
      const movedPiece = pos.board.get(move.to);
      if (movedPiece && movedPiece.role !== 'pawn' && movedPiece.role !== 'king') {
        const oppColor = mover === 'white' ? 'black' : 'white';
        const attackers = pos.kingAttackers(move.to, oppColor, pos.board.occupied);
        const defenders = pos.kingAttackers(move.to, mover, pos.board.occupied);
        if (attackers.nonEmpty() && attackers.size() >= defenders.size()) {
          return true;
        }
      }
    }
  }

  return false;
}

export function classifyMove(params: {
  fenBefore: string;
  fenAfter: string;
  mover: Side;
  playedUci: string;
  bestMoveUci: string;
  bestEvalWhite: EngineEval;
  playedEvalWhite: EngineEval;
  expectedBest: number;
  expectedPlayed: number;
  expectedLoss: number;
  secondBestExpected?: number;
}): MoveClassification {
  const {
    fenBefore,
    fenAfter,
    mover,
    playedUci,
    bestMoveUci,
    bestEvalWhite,
    playedEvalWhite,
    expectedBest,
    expectedPlayed,
    expectedLoss,
    secondBestExpected,
  } = params;

  const bestCpMover = evalToCentipawnsForMover(bestEvalWhite, mover);
  const playedCpMover = evalToCentipawnsForMover(playedEvalWhite, mover);

  // Missed Win: had clear winning advantage (or forced mate) and threw it away
  const hadClearWin =
    (bestEvalWhite.type === 'mate' &&
      ((mover === 'white' && bestEvalWhite.value > 0) ||
        (mover === 'black' && bestEvalWhite.value < 0))) ||
    expectedBest >= 0.85;
  const lostWin = expectedPlayed <= 0.65 && expectedLoss >= 0.18;
  if (playedUci !== bestMoveUci && hadClearWin && lostWin) {
    return 'missed_win';
  }

  if (
    isObjectivelyBrilliantSacrifice({
      fenBefore,
      fenAfter,
      mover,
      playedUci,
      bestMoveUci,
      expectedBest,
      expectedLoss,
      secondBestExpected,
    })
  ) {
    return 'brilliant';
  }

  if (playedUci === bestMoveUci || (expectedLoss <= 0.004 && bestCpMover - playedCpMover <= 5)) {
    if (
      playedUci === bestMoveUci &&
      secondBestExpected !== undefined &&
      expectedBest - secondBestExpected >= 0.08 &&
      expectedBest < 0.94 &&
      expectedPlayed >= 0.35
    ) {
      return 'great';
    }
    return 'best';
  }
  if (expectedLoss <= 0.02) return 'excellent';
  if (expectedLoss <= 0.05) return 'good';
  if (expectedLoss <= 0.10) return 'inaccuracy';
  if (expectedLoss <= 0.20) return 'mistake';
  return 'blunder';
}

export function buildMoveAnalysis(params: {
  depth: number;
  provisional: boolean;
  fenBefore: string;
  fenAfter: string;
  mover: Side;
  playedUci: string;
  bestMoveUci: string;
  bestMoveSan: string;
  bestEvalWhite: EngineEval;
  playedEvalWhite: EngineEval;
  bestWdlMover?: WdlTriple;
  playedWdlMover?: WdlTriple;
  secondBestWdlMover?: WdlTriple;
  bestPvUci: string[];
  bestPvSan: string[];
  multiPvLines?: EngineLine[];
  multiPvRequested?: number;
  fromCache?: boolean;
}): MoveAnalysis {
  const bestWdlMover = params.bestWdlMover ?? evalToFallbackWdlMover(params.bestEvalWhite, params.mover);
  const playedWdlMover =
    params.playedWdlMover ?? evalToFallbackWdlMover(params.playedEvalWhite, params.mover);

  const expectedBest = expectedScoreFromWdl(bestWdlMover);
  const expectedPlayed = expectedScoreFromWdl(playedWdlMover);
  const { expectedLoss, accuracy } = computeMoveAccuracy(expectedBest, expectedPlayed);
  const secondBestExpected = params.secondBestWdlMover
    ? expectedScoreFromWdl(params.secondBestWdlMover)
    : undefined;

  const bestCp = evalToCentipawnsForMover(params.bestEvalWhite, params.mover);
  const playedCp = evalToCentipawnsForMover(params.playedEvalWhite, params.mover);
  const centipawnLoss = Math.max(0, bestCp - playedCp);

  const classification = classifyMove({
    fenBefore: params.fenBefore,
    fenAfter: params.fenAfter,
    mover: params.mover,
    playedUci: params.playedUci,
    bestMoveUci: params.bestMoveUci,
    bestEvalWhite: params.bestEvalWhite,
    playedEvalWhite: params.playedEvalWhite,
    expectedBest,
    expectedPlayed,
    expectedLoss,
    secondBestExpected,
  });

  return {
    depth: params.depth,
    provisional: params.provisional,
    bestMoveUci: params.bestMoveUci,
    bestMoveSan: params.bestMoveSan,
    bestEvalWhite: params.bestEvalWhite,
    playedEvalWhite: params.playedEvalWhite,
    evalBeforeWhite: params.bestEvalWhite,
    evalAfterWhite: params.playedEvalWhite,
    bestWdlMover,
    playedWdlMover,
    expectedBest,
    expectedPlayed,
    expectedLoss,
    accuracy,
    classification,
    centipawnLoss,
    bestPvUci: params.bestPvUci,
    bestPvSan: params.bestPvSan,
    multiPvLines: params.multiPvLines,
    multiPvRequested: params.multiPvRequested,
    fromCache: params.fromCache,
  };
}

function emptyCounts(): Record<MoveClassification, number> {
  return {
    brilliant: 0,
    great: 0,
    best: 0,
    excellent: 0,
    good: 0,
    inaccuracy: 0,
    mistake: 0,
    blunder: 0,
    missed_win: 0,
  };
}

export function computeGameAccuracySummary(
  mainline: MoveNode[],
  targetDepth: number
): GameAccuracySummary {
  const counts: Record<Side, Record<MoveClassification, number>> = {
    white: emptyCounts(),
    black: emptyCounts(),
  };

  let whiteSum = 0;
  let whiteCount = 0;
  let blackSum = 0;
  let blackCount = 0;
  let anyProvisional = false;
  let analyzedMoves = 0;
  let completedAtTargetDepth = 0;

  for (const node of mainline) {
    if (!node.analysis) continue;
    analyzedMoves++;
    if (node.analysis.depth >= targetDepth) {
      completedAtTargetDepth++;
    }
    if (node.analysis.provisional) anyProvisional = true;
    counts[node.turn][node.analysis.classification]++;
    if (node.turn === 'white') {
      whiteSum += node.analysis.accuracy;
      whiteCount++;
    } else {
      blackSum += node.analysis.accuracy;
      blackCount++;
    }
  }

  const totalCount = whiteCount + blackCount;
  const white = whiteCount > 0 ? Math.round((whiteSum / whiteCount) * 10) / 10 : 0;
  const black = blackCount > 0 ? Math.round((blackSum / blackCount) * 10) / 10 : 0;
  const overall =
    totalCount > 0 ? Math.round(((whiteSum + blackSum) / totalCount) * 10) / 10 : 0;

  return {
    overall,
    white,
    black,
    provisional: analyzedMoves < mainline.length || anyProvisional,
    analyzedMoves,
    completedAtTargetDepth,
    totalMoves: mainline.length,
    targetDepth,
    counts,
  };
}

export function isQuestionableClassification(c: MoveClassification): boolean {
  return c === 'inaccuracy' || c === 'mistake' || c === 'blunder' || c === 'missed_win';
}

export function classificationLabel(c: MoveClassification): string {
  switch (c) {
    case 'brilliant':
      return 'Brilliant';
    case 'great':
      return 'Great';
    case 'best':
      return 'Best';
    case 'excellent':
      return 'Excellent';
    case 'good':
      return 'Good';
    case 'inaccuracy':
      return 'Inaccuracy';
    case 'mistake':
      return 'Mistake';
    case 'blunder':
      return 'Blunder';
    case 'missed_win':
      return 'Missed Win';
  }
}
