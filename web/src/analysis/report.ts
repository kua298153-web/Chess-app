import type {
  GamePhase,
  GameReportData,
  KeyMoment,
  MoveClassification,
  MoveNode,
  PhaseSideMetrics,
  PiecePerformanceEntry,
  PieceRole,
  Side,
  SideReportMetrics,
} from '../types/chess.ts';
import { formatEvalShort } from '../engine/uciParser.ts';
import { classificationLabel, computeGameAccuracySummary } from './accuracy.ts';

const NON_PAWN_MATERIAL: Record<string, number> = {
  n: 3,
  b: 3,
  r: 5,
  q: 9,
};

const PIECE_ORDER: Array<{ role: PieceRole; label: string }> = [
  { role: 'queen', label: 'Queen' },
  { role: 'rook', label: 'Rook' },
  { role: 'bishop', label: 'Bishop' },
  { role: 'knight', label: 'Knight' },
  { role: 'pawn', label: 'Pawn' },
  { role: 'king', label: 'King' },
];

function computeNonPawnMaterialBySide(fen: string): {
  whiteNonPawn: number;
  blackNonPawn: number;
  whiteQueens: number;
  blackQueens: number;
} {
  const board = fen.split(/\s+/)[0] ?? '';
  let whiteNonPawn = 0;
  let blackNonPawn = 0;
  let whiteQueens = 0;
  let blackQueens = 0;

  for (const ch of board) {
    const lower = ch.toLowerCase();
    const val = NON_PAWN_MATERIAL[lower];
    if (!val) continue;
    if (ch >= 'A' && ch <= 'Z') {
      whiteNonPawn += val;
      if (lower === 'q') whiteQueens++;
    } else {
      blackNonPawn += val;
      if (lower === 'q') blackQueens++;
    }
  }

  return { whiteNonPawn, blackNonPawn, whiteQueens, blackQueens };
}

export function determinePhaseBoundaries(mainline: MoveNode[]): {
  openingEndPly: number;
  endgameStartPly: number | null;
} {
  if (mainline.length === 0) {
    return { openingEndPly: 0, endgameStartPly: null };
  }

  let openingEndPly = Math.min(16, mainline.length);
  let endgameStartPly: number | null = null;

  for (let i = 0; i < mainline.length; i++) {
    const ply = i + 1;
    const mat = computeNonPawnMaterialBySide(mainline[i].fenAfter);
    const queensOff = mat.whiteQueens === 0 && mat.blackQueens === 0;
    const lowNonPawn = mat.whiteNonPawn <= 13 && mat.blackNonPawn <= 13;

    if (queensOff && i >= 6 && openingEndPly > ply) {
      openingEndPly = ply;
    }

    if ((lowNonPawn || (queensOff && (mat.whiteNonPawn <= 10 || mat.blackNonPawn <= 10))) && ply > 8) {
      endgameStartPly = ply;
      if (openingEndPly >= endgameStartPly) {
        openingEndPly = Math.max(4, endgameStartPly - 1);
      }
      break;
    }
  }

  return { openingEndPly, endgameStartPly };
}

export function getMovePhase(
  ply: number,
  boundaries: { openingEndPly: number; endgameStartPly: number | null }
): GamePhase {
  if (boundaries.endgameStartPly !== null && ply >= boundaries.endgameStartPly) {
    return 'endgame';
  }
  if (ply <= boundaries.openingEndPly) {
    return 'opening';
  }
  return 'middlegame';
}

export function detectPieceRoleFromSan(san: string): PieceRole {
  if (!san) return 'pawn';
  if (san.startsWith('O-O')) return 'king';
  switch (san[0]) {
    case 'N':
      return 'knight';
    case 'B':
      return 'bishop';
    case 'R':
      return 'rook';
    case 'Q':
      return 'queen';
    case 'K':
      return 'king';
    default:
      return 'pawn';
  }
}

export function estimatePerformanceRating(params: {
  accuracy: number | null;
  analyzedMoves: number;
  avgCpLoss: number;
  criticalErrors: number;
}): number | null {
  const { accuracy, analyzedMoves, avgCpLoss, criticalErrors } = params;
  if (accuracy === null || analyzedMoves === 0) {
    return null;
  }

  let base: number;
  if (accuracy >= 92) {
    base = 2150 + (accuracy - 92) * 55;
  } else if (accuracy >= 82) {
    base = 1750 + (accuracy - 82) * 40;
  } else if (accuracy >= 65) {
    base = 1250 + (accuracy - 65) * 29.4;
  } else {
    base = 700 + accuracy * 8.46;
  }

  // Slight adjustment for extreme CP loss or blunder rate over analyzed moves
  const errorRate = criticalErrors / Math.max(1, analyzedMoves);
  const cpPenalty = Math.min(180, Math.max(0, (avgCpLoss - 35) * 0.6));
  const raw = base - cpPenalty - errorRate * 160;
  return Math.max(600, Math.min(2850, Math.round(raw / 5) * 5));
}

function emptyPhaseAcc(): Record<
  GamePhase,
  { accSum: number; cpSum: number; moves: number }
> {
  return {
    opening: { accSum: 0, cpSum: 0, moves: 0 },
    middlegame: { accSum: 0, cpSum: 0, moves: 0 },
    endgame: { accSum: 0, cpSum: 0, moves: 0 },
  };
}

function finalizePhase(bucket: {
  accSum: number;
  cpSum: number;
  moves: number;
}): PhaseSideMetrics {
  if (bucket.moves === 0) {
    return { accuracy: null, moves: 0, avgCpLoss: 0 };
  }
  return {
    accuracy: Math.round((bucket.accSum / bucket.moves) * 10) / 10,
    moves: bucket.moves,
    avgCpLoss: Math.round(bucket.cpSum / bucket.moves),
  };
}

function buildKeyMomentReason(node: MoveNode): string {
  const a = node.analysis!;
  const swingPct = Math.round(a.expectedLoss * 1000) / 10;
  if (a.classification === 'brilliant') {
    return `Brilliant sacrifice or resource keeping ${formatEvalShort(a.playedEvalWhite)}.`;
  }
  if (a.classification === 'great') {
    return `Only strong move finding ${node.san} (${formatEvalShort(a.playedEvalWhite)}).`;
  }
  if (a.classification === 'missed_win') {
    return `Missed winning ${a.bestMoveSan} (${formatEvalShort(a.bestEvalWhite)}), dropping ${swingPct.toFixed(1)}% winning chances.`;
  }
  if (a.playedEvalWhite.type === 'mate' && ((node.turn === 'white' && a.playedEvalWhite.value < 0) || (node.turn === 'black' && a.playedEvalWhite.value > 0))) {
    return `Allows forced mate in ${Math.abs(a.playedEvalWhite.value)}. Best was ${a.bestMoveSan}.`;
  }
  if (a.classification === 'blunder' || a.classification === 'mistake' || a.classification === 'inaccuracy') {
    return `${classificationLabel(a.classification)}: ${a.bestMoveSan} (${formatEvalShort(a.bestEvalWhite)}) was ${a.centipawnLoss} cp stronger.`;
  }
  return `Top engine choice maintaining ${formatEvalShort(a.playedEvalWhite)}.`;
}

export function computeGameReport(
  mainline: MoveNode[],
  targetDepth: number
): GameReportData {
  const summary = computeGameAccuracySummary(mainline, targetDepth);
  const phaseRanges = determinePhaseBoundaries(mainline);

  const sideAccum: Record<
    Side,
    {
      analyzedMoves: number;
      accSum: number;
      cpSum: number;
      checks: number;
      captures: number;
      criticalErrors: number;
      tacticalFinds: number;
      phases: Record<GamePhase, { accSum: number; cpSum: number; moves: number }>;
    }
  > = {
    white: {
      analyzedMoves: 0,
      accSum: 0,
      cpSum: 0,
      checks: 0,
      captures: 0,
      criticalErrors: 0,
      tacticalFinds: 0,
      phases: emptyPhaseAcc(),
    },
    black: {
      analyzedMoves: 0,
      accSum: 0,
      cpSum: 0,
      checks: 0,
      captures: 0,
      criticalErrors: 0,
      tacticalFinds: 0,
      phases: emptyPhaseAcc(),
    },
  };

  const pieceMap = new Map<
    PieceRole,
    {
      white: { moves: number; accSum: number; mistakes: number };
      black: { moves: number; accSum: number; mistakes: number };
    }
  >();

  for (const p of PIECE_ORDER) {
    pieceMap.set(p.role, {
      white: { moves: 0, accSum: 0, mistakes: 0 },
      black: { moves: 0, accSum: 0, mistakes: 0 },
    });
  }

  const allMoments: Array<KeyMoment & { score: number }> = [];

  for (let i = 0; i < mainline.length; i++) {
    const node = mainline[i];
    const ply = i + 1;
    const s = sideAccum[node.turn];

    if (node.san.includes('+') || node.san.includes('#')) s.checks++;
    if (node.san.includes('x')) s.captures++;

    const a = node.analysis;
    if (!a) continue;

    s.analyzedMoves++;
    s.accSum += a.accuracy;
    s.cpSum += Math.min(2000, a.centipawnLoss);

    const cls = a.classification;
    const isError =
      cls === 'inaccuracy' || cls === 'mistake' || cls === 'blunder' || cls === 'missed_win';
    const isCritical = cls === 'mistake' || cls === 'blunder' || cls === 'missed_win';
    if (isCritical) s.criticalErrors++;
    if (cls === 'brilliant' || cls === 'great') s.tacticalFinds++;

    const phase = getMovePhase(ply, phaseRanges);
    s.phases[phase].moves++;
    s.phases[phase].accSum += a.accuracy;
    s.phases[phase].cpSum += Math.min(2000, a.centipawnLoss);

    const role = detectPieceRoleFromSan(node.san);
    const pBucket = pieceMap.get(role)![node.turn];
    pBucket.moves++;
    pBucket.accSum += a.accuracy;
    if (isError) pBucket.mistakes++;

    const swingPct = Math.round(a.expectedLoss * 1000) / 10;
    const isInteresting =
      isError || cls === 'brilliant' || cls === 'great' || a.centipawnLoss >= 50;

    if (isInteresting) {
      const bonus =
        cls === 'brilliant'
          ? 35
          : cls === 'great'
            ? 25
            : cls === 'blunder' || cls === 'missed_win'
              ? 30
              : cls === 'mistake'
                ? 15
                : 0;
      allMoments.push({
        nodeId: node.id,
        ply,
        moveNumber: node.moveNumber,
        side: node.turn,
        san: node.san,
        bestMoveSan: a.bestMoveSan,
        classification: cls,
        accuracy: a.accuracy,
        centipawnLoss: a.centipawnLoss,
        expectedSwingPct: swingPct,
        evalBefore: a.evalBeforeWhite ?? a.bestEvalWhite,
        evalAfter: a.evalAfterWhite ?? a.playedEvalWhite,
        reason: buildKeyMomentReason(node),
        score: swingPct + bonus + Math.min(40, a.centipawnLoss / 20),
      });
    }
  }

  const finalizeSide = (side: Side): SideReportMetrics => {
    const s = sideAccum[side];
    const accuracy =
      s.analyzedMoves > 0 ? Math.round((s.accSum / s.analyzedMoves) * 10) / 10 : null;
    const avgCpLoss = s.analyzedMoves > 0 ? Math.round(s.cpSum / s.analyzedMoves) : 0;
    return {
      accuracy,
      analyzedMoves: s.analyzedMoves,
      avgCpLoss,
      checks: s.checks,
      captures: s.captures,
      criticalErrors: s.criticalErrors,
      tacticalFinds: s.tacticalFinds,
      estimatedRating: estimatePerformanceRating({
        accuracy,
        analyzedMoves: s.analyzedMoves,
        avgCpLoss,
        criticalErrors: s.criticalErrors,
      }),
      phases: {
        opening: finalizePhase(s.phases.opening),
        middlegame: finalizePhase(s.phases.middlegame),
        endgame: finalizePhase(s.phases.endgame),
      },
    };
  };

  const piecePerformance: PiecePerformanceEntry[] = PIECE_ORDER.map(({ role, label }) => {
    const data = pieceMap.get(role)!;
    return {
      role,
      label,
      whiteMoves: data.white.moves,
      whiteAccuracy:
        data.white.moves > 0
          ? Math.round((data.white.accSum / data.white.moves) * 10) / 10
          : null,
      whiteMistakes: data.white.mistakes,
      blackMoves: data.black.moves,
      blackAccuracy:
        data.black.moves > 0
          ? Math.round((data.black.accSum / data.black.moves) * 10) / 10
          : null,
      blackMistakes: data.black.mistakes,
    };
  });

  const stripScore = ({ score: _s, ...m }: KeyMoment & { score: number }): KeyMoment => m;

  const keyMoments = [...allMoments]
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map(stripScore);

  const mistakeSet: ReadonlySet<MoveClassification> = new Set([
    'blunder',
    'missed_win',
    'mistake',
    'inaccuracy',
  ]);
  const biggestMistakes = allMoments
    .filter((m) => mistakeSet.has(m.classification))
    .sort((a, b) => b.expectedSwingPct - a.expectedSwingPct || b.centipawnLoss - a.centipawnLoss)
    .slice(0, 6)
    .map(stripScore);

  const bestMoments = allMoments
    .filter((m) => m.classification === 'brilliant' || m.classification === 'great')
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map(stripScore);

  return {
    summary,
    white: finalizeSide('white'),
    black: finalizeSide('black'),
    piecePerformance,
    keyMoments,
    biggestMistakes,
    bestMoments,
    phaseRanges,
  };
}
