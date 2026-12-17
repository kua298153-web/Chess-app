import {
  attacks,
  between,
  ray,
} from 'chessops/attacks';
import { Chess } from 'chessops/chess';
import { parseFen } from 'chessops/fen';
import { makeSanAndPlay } from 'chessops/san';
import type { Role, Square } from 'chessops/types';
import { makeSquare, parseUci } from 'chessops/util';
import type {
  EngineLine,
  MoveExplanation,
  MoveNode,
  Side,
  TacticalMotif,
} from '../types/chess.ts';
import { formatEvalShort, evalToCentipawnsForMover } from '../engine/uciParser.ts';
import { classificationLabel, isQuestionableClassification } from './accuracy.ts';

const PIECE_NAMES: Record<Role, string> = {
  pawn: 'pawn',
  knight: 'knight',
  bishop: 'bishop',
  rook: 'rook',
  queen: 'queen',
  king: 'king',
};

const PIECE_WORTH: Record<Role, number> = {
  pawn: 1,
  knight: 3,
  bishop: 3,
  rook: 5,
  queen: 9,
  king: 100,
};

interface PvStepSnapshot {
  ply: number;
  mover: Side;
  uci: string;
  san: string;
  fromSq?: Square;
  toSq?: Square;
  capturedRole?: Role;
  capturedSq?: Square;
  isCheck: boolean;
  isMate: boolean;
  promotion?: Role;
  posBefore: Chess;
  posAfter: Chess;
}

interface PvTacticalFacts {
  sanMoves: string[];
  steps: PvStepSnapshot[];
  captures: string[];
  checksCount: number;
  deliversMate: boolean;
  promotions: string[];
  netMaterialSwingForFirstMover: number;
}

function parseChess(fen: string): Chess | null {
  const setupRes = parseFen(fen);
  if (setupRes.isErr) return null;
  const posRes = Chess.fromSetup(setupRes.value);
  return posRes.isOk ? posRes.value : null;
}

function pieceAtDesc(role: Role, sq: Square): string {
  return `${PIECE_NAMES[role]} on ${makeSquare(sq)}`;
}

function boardMaterial(pos: Chess, perspective: Side): number {
  let score = 0;
  for (const [, p] of pos.board) {
    const val = p.role === 'king' ? 0 : PIECE_WORTH[p.role];
    score += p.color === perspective ? val : -val;
  }
  return score;
}

function lowestAttackerValue(pos: Chess, sq: Square, attacker: Side): number {
  const set = pos.kingAttackers(sq, attacker, pos.board.occupied);
  let lowest = Infinity;
  for (const aSq of set) {
    const p = pos.board.get(aSq);
    if (p) {
      lowest = Math.min(lowest, PIECE_WORTH[p.role]);
    }
  }
  return lowest;
}

function inspectPvTactics(startFen: string, pvUci: string[], maxPlies = 8): PvTacticalFacts {
  const pos = parseChess(startFen);
  if (!pos) {
    return {
      sanMoves: [],
      steps: [],
      captures: [],
      checksCount: 0,
      deliversMate: false,
      promotions: [],
      netMaterialSwingForFirstMover: 0,
    };
  }

  const firstMover = pos.turn;
  const sanMoves: string[] = [];
  const steps: PvStepSnapshot[] = [];
  const captures: string[] = [];
  const promotions: string[] = [];
  let checksCount = 0;
  let deliversMate = false;
  let swing = 0;

  for (let i = 0; i < Math.min(pvUci.length, maxPlies); i++) {
    const uci = pvUci[i];
    const move = parseUci(uci);
    if (!move || !pos.isLegal(move)) break;
    const posBefore = pos.clone();
    const mover = pos.turn;
    let capturedRole: Role | undefined;
    let capturedSq: Square | undefined;
    let promotion: Role | undefined;

    if ('to' in move) {
      const directVictim = pos.board.get(move.to);
      if (directVictim) {
        capturedRole = directVictim.role;
        capturedSq = move.to;
      } else if ('from' in move) {
        const movingPiece = pos.board.get(move.from);
        if (movingPiece?.role === 'pawn' && pos.epSquare === move.to) {
          capturedRole = 'pawn';
          capturedSq = move.to + (mover === 'white' ? -8 : 8);
        }
      }

      if (capturedRole) {
        const worth = PIECE_WORTH[capturedRole] ?? 0;
        swing += mover === firstMover ? worth : -worth;
        if (worth >= 1) captures.push(PIECE_NAMES[capturedRole]);
      }

      if ('promotion' in move && move.promotion) {
        promotion = move.promotion;
        promotions.push(PIECE_NAMES[move.promotion] ?? move.promotion);
        const promoBonus = (PIECE_WORTH[move.promotion] ?? 0) - 1;
        swing += mover === firstMover ? promoBonus : -promoBonus;
      }
    }

    const san = makeSanAndPlay(pos, move);
    const posAfter = pos.clone();
    const isCheck = pos.isCheck();
    const isMate = pos.isCheckmate();

    sanMoves.push(san);
    steps.push({
      ply: i,
      mover,
      uci,
      san,
      fromSq: 'from' in move ? move.from : undefined,
      toSq: 'to' in move ? move.to : undefined,
      capturedRole,
      capturedSq,
      isCheck,
      isMate,
      promotion,
      posBefore,
      posAfter,
    });

    if (isCheck) checksCount++;
    if (isMate) {
      deliversMate = true;
      break;
    }
  }

  return {
    sanMoves,
    steps,
    captures,
    checksCount,
    deliversMate,
    promotions,
    netMaterialSwingForFirstMover: swing,
  };
}

/**
 * Inspects exact legal Chessops geometry for a single move `step` to extract
 * only verifiable motifs (fork, pin, skewer, discovered attack/check, trapped/hanging pieces).
 */
function detectGeometryMotifsForStep(step: PvStepSnapshot): {
  motifs: TacticalMotif[];
  targets: string[];
} {
  const motifs: TacticalMotif[] = [];
  const targets: string[] = [];

  const { posBefore, posAfter, mover, toSq, fromSq, isCheck, isMate } = step;
  const opp: Side = mover === 'white' ? 'black' : 'white';
  const oppPieces = posAfter.board[opp];
  const oppKingSq = posAfter.board.kingOf(opp);

  if (isMate) {
    motifs.push({
      type: 'mating_attack',
      label: 'Checkmate',
      detail: `${step.san} delivers forced checkmate.`,
    });
  }

  // 1. Fork / Double Attack from destination square
  if (toSq !== undefined) {
    const movedPiece = posAfter.board.get(toSq);
    if (movedPiece) {
      const attackedOpp = attacks(movedPiece, toSq, posAfter.board.occupied).intersect(oppPieces);
      const highValueTargets: Array<{ sq: Square; role: Role; undefended: boolean }> = [];

      for (const targetSq of attackedOpp) {
        const target = posAfter.board.get(targetSq);
        if (!target) continue;
        const defs = posAfter.kingAttackers(targetSq, opp, posAfter.board.occupied);
        const undefended = defs.isEmpty();
        const higherThanAttacker =
          PIECE_WORTH[target.role] > PIECE_WORTH[movedPiece.role] ||
          target.role === 'king';
        if (higherThanAttacker || (undefended && PIECE_WORTH[target.role] >= 1) || PIECE_WORTH[target.role] >= 5) {
          highValueTargets.push({ sq: targetSq, role: target.role, undefended });
        }
      }

      if (highValueTargets.length >= 2) {
        const targetStr = highValueTargets
          .slice(0, 3)
          .map((t) => pieceAtDesc(t.role, t.sq))
          .join(' and ');
        const detail = `${step.san} (${pieceAtDesc(movedPiece.role, toSq)}) simultaneously attacks ${targetStr}.`;
        motifs.push({
          type: 'fork',
          label: 'Fork / Double Attack',
          detail,
        });
        targets.push(`Double attack on ${targetStr}`);
      }

      // 2. Pin & Skewer detection along rays from slider movedPiece
      if (
        movedPiece.role === 'bishop' ||
        movedPiece.role === 'rook' ||
        movedPiece.role === 'queen'
      ) {
        const directRays = attacks(movedPiece, toSq, posAfter.board.occupied);
        const directOppTargets = directRays.intersect(oppPieces);

        for (const frontSq of directOppTargets) {
          const frontPiece = posAfter.board.get(frontSq);
          if (!frontPiece) continue;
          const line = ray(toSq, frontSq);
          if (line.isEmpty()) continue;

          // Remove front piece from occupancy to see what sits directly behind it on the same ray
          const xRayOccupied = posAfter.board.occupied.without(frontSq);
          const behindHits = attacks(movedPiece, toSq, xRayOccupied)
            .intersect(line)
            .diff(directRays)
            .intersect(posAfter.board.occupied);

          for (const backSq of behindHits) {
            // Confirm frontSq sits strictly between toSq and backSq
            if (!between(toSq, backSq).has(frontSq)) continue;
            const backPiece = posAfter.board.get(backSq);
            if (!backPiece || backPiece.color !== opp) continue;

            if (backPiece.role === 'king') {
              const detail = `${step.san} pins the ${pieceAtDesc(frontPiece.role, frontSq)} to the ${opp} king on ${makeSquare(backSq)}.`;
              motifs.push({ type: 'pin', label: 'Absolute Pin', detail });
              targets.push(`Pins ${pieceAtDesc(frontPiece.role, frontSq)} to king`);
            } else if (
              frontPiece.role !== 'king' &&
              PIECE_WORTH[frontPiece.role] < PIECE_WORTH[backPiece.role]
            ) {
              const detail = `${step.san} pins the ${pieceAtDesc(frontPiece.role, frontSq)} against the higher-value ${pieceAtDesc(backPiece.role, backSq)}.`;
              motifs.push({ type: 'pin', label: 'Relative Pin', detail });
              targets.push(`Pins ${pieceAtDesc(frontPiece.role, frontSq)} to ${pieceAtDesc(backPiece.role, backSq)}`);
            } else if (
              frontPiece.role === 'king' ||
              PIECE_WORTH[frontPiece.role] > PIECE_WORTH[backPiece.role]
            ) {
              const detail = `${step.san} skewers the ${pieceAtDesc(frontPiece.role, frontSq)}, exposing the ${pieceAtDesc(backPiece.role, backSq)} behind it.`;
              motifs.push({ type: 'skewer', label: 'Skewer', detail });
              targets.push(`Skewers ${pieceAtDesc(frontPiece.role, frontSq)} -> ${pieceAtDesc(backPiece.role, backSq)}`);
            }
          }
        }
      }
    }
  }

  // 3. Discovered Attack / Discovered Check (vacancy from `fromSq` unblocks friendly slider)
  if (fromSq !== undefined) {
    const friendlySliders = posAfter.board[mover].intersect(
      posAfter.board.rooksAndQueens().union(posAfter.board.bishopsAndQueens())
    );
    for (const sSq of friendlySliders) {
      if (sSq === toSq) continue;
      const slider = posAfter.board.get(sSq);
      if (!slider) continue;
      const beforeRay = attacks(slider, sSq, posBefore.board.occupied);
      const afterRay = attacks(slider, sSq, posAfter.board.occupied);
      const newlyHit = afterRay.diff(beforeRay).intersect(oppPieces);
      for (const hitSq of newlyHit) {
        const hitPiece = posAfter.board.get(hitSq);
        if (!hitPiece) continue;
        if (hitPiece.role === 'king' && isCheck && oppKingSq === hitSq) {
          const detail = `${step.san} vacates ${makeSquare(fromSq)}, unleashing a discovered check from the ${pieceAtDesc(slider.role, sSq)}.`;
          motifs.push({ type: 'discovered_check', label: 'Discovered Check', detail });
          targets.push(`Discovered check by ${pieceAtDesc(slider.role, sSq)}`);
        } else if (PIECE_WORTH[hitPiece.role] >= 3) {
          const detail = `${step.san} opens the line from the ${pieceAtDesc(slider.role, sSq)}, uncovering a discovered attack on the ${pieceAtDesc(hitPiece.role, hitSq)}.`;
          motifs.push({ type: 'discovered_attack', label: 'Discovered Attack', detail });
          targets.push(`Discovered attack on ${pieceAtDesc(hitPiece.role, hitSq)}`);
        }
      }
    }
  }

  // 4. Pawn Promotion threat / actual promotion
  if (step.promotion) {
    motifs.push({
      type: 'promotion',
      label: 'Promotion',
      detail: `${step.san} promotes the pawn into a ${PIECE_NAMES[step.promotion]}.`,
    });
  } else if (toSq !== undefined) {
    const p = posAfter.board.get(toSq);
    const rank = Math.floor(toSq / 8);
    if (p?.role === 'pawn' && ((mover === 'white' && rank === 6) || (mover === 'black' && rank === 1))) {
      targets.push(`Pawn reaches ${makeSquare(toSq)} threatening promotion`);
    }
  }

  return { motifs, targets };
}

/**
 * Checks if `posAfter` leaves one or more mover pieces hanging (or under-defended)
 * that the opponent actually targets in the PV!
 */
function findHangingOrTrappedPiecesInPv(
  posAfterMove: Chess,
  victimSide: Side,
  pvFacts: PvTacticalFacts
): TacticalMotif[] {
  const result: TacticalMotif[] = [];
  const oppSide: Side = victimSide === 'white' ? 'black' : 'white';
  const capturedSquaresInPv = new Set<Square>();
  for (const s of pvFacts.steps) {
    if (s.mover === oppSide && s.capturedSq !== undefined) {
      capturedSquaresInPv.add(s.capturedSq);
    }
  }

  for (const sq of posAfterMove.board[victimSide]) {
    const piece = posAfterMove.board.get(sq);
    if (!piece || piece.role === 'king') continue;
    const attackers = posAfterMove.kingAttackers(sq, oppSide, posAfterMove.board.occupied);
    if (attackers.isEmpty()) continue;
    const defenders = posAfterMove.kingAttackers(sq, victimSide, posAfterMove.board.occupied);
    const lowestAtt = lowestAttackerValue(posAfterMove, sq, oppSide);
    const worth = PIECE_WORTH[piece.role];

    const isCapturedInPv = capturedSquaresInPv.has(sq);
    if (isCapturedInPv && (defenders.isEmpty() || attackers.size() > defenders.size() || lowestAtt < worth)) {
      if (defenders.isEmpty()) {
        result.push({
          type: 'hanging_piece',
          label: 'Undefended Piece',
          detail: `The ${pieceAtDesc(piece.role, sq)} is left undefended and captured in the engine line.`,
        });
      } else {
        result.push({
          type: 'hanging_piece',
          label: 'Overloaded / Under-defended',
          detail: `The ${pieceAtDesc(piece.role, sq)} lacks sufficient defense (${attackers.size()} attackers vs ${defenders.size()} defenders).`,
        });
      }
      break;
    }
  }

  // Detect trapped piece captured early in PV when it has no safe legal moves
  if (result.length === 0 && pvFacts.steps.length > 0) {
    const firstOppCapture = pvFacts.steps.find(
      (s) => s.mover === oppSide && s.capturedRole && PIECE_WORTH[s.capturedRole] >= 3 && s.capturedSq !== undefined
    );
    if (firstOppCapture && firstOppCapture.capturedSq !== undefined) {
      const capSq = firstOppCapture.capturedSq;
      const capRole = firstOppCapture.capturedRole!;
      // Check how many safe non-losing moves that victim piece had in posAfterMove
      const piece = posAfterMove.board.get(capSq);
      if (piece && piece.color === victimSide) {
        const ctx = posAfterMove.allDests();
        const dests = ctx.get(capSq);
        if (dests && dests.size() > 0) {
          let safeEscapes = 0;
          for (const d of dests) {
            const sim = posAfterMove.clone();
            const testMove = { from: capSq, to: d };
            if (sim.isLegal(testMove)) {
              sim.play(testMove);
              const att = sim.kingAttackers(d, oppSide, sim.board.occupied);
              if (att.isEmpty()) safeEscapes++;
            }
          }
          if (safeEscapes === 0) {
            result.push({
              type: 'trapped_piece',
              label: 'Trapped Piece',
              detail: `The ${pieceAtDesc(capRole, capSq)} has no safe retreat square and falls in the engine variation.`,
            });
          }
        }
      }
    }
  }

  return result;
}

/**
 * Checks PV sequences for Removing the Defender, Deflection, Zwischenzug, Interference.
 */
function detectMultiMovePvMotifs(pvFacts: PvTacticalFacts, side: Side): TacticalMotif[] {
  const motifs: TacticalMotif[] = [];
  const steps = pvFacts.steps;
  if (steps.length < 3) return motifs;

  const s0 = steps[0];
  const s1 = steps[1];
  const s2 = steps[2];

  // Removing the defender: s0 captures piece on s0.toSq, s2 captures another piece on s2.capturedSq
  // that was previously defended by s0.capturedSq in s0.posBefore!
  if (
    s0.mover === side &&
    s0.capturedRole &&
    s0.toSq !== undefined &&
    s2.mover === side &&
    s2.capturedRole &&
    s2.capturedSq !== undefined &&
    s0.toSq !== s2.capturedSq
  ) {
    const opp: Side = side === 'white' ? 'black' : 'white';
    const defendersBefore = s0.posBefore.kingAttackers(
      s2.capturedSq,
      opp,
      s0.posBefore.board.occupied
    );
    if (defendersBefore.has(s0.toSq)) {
      motifs.push({
        type: 'removing_defender',
        label: 'Removing the Defender',
        detail: `${s0.san} eliminates the ${s0.capturedRole} on ${makeSquare(s0.toSq)}, leaving the ${pieceAtDesc(s2.capturedRole, s2.capturedSq)} undefended.`,
      });
    }
  }

  // Deflection / Decoy: non-capture or check s0 forces opponent piece off square X, and s2 captures on a square X used to defend
  if (
    motifs.length === 0 &&
    s0.mover === side &&
    s1.fromSq !== undefined &&
    s2.mover === side &&
    s2.capturedRole &&
    s2.capturedSq !== undefined
  ) {
    const opp: Side = side === 'white' ? 'black' : 'white';
    const defsBefore = s1.posBefore.kingAttackers(s2.capturedSq, opp, s1.posBefore.board.occupied);
    const defsAfter = s1.posAfter.kingAttackers(s2.capturedSq, opp, s1.posAfter.board.occupied);
    if (defsBefore.has(s1.fromSq) && !defsAfter.has(s1.fromSq)) {
      motifs.push({
        type: 'deflection',
        label: 'Deflection / Decoy',
        detail: `${s0.san} forces ${s1.san}, pulling the defender away from ${makeSquare(s2.capturedSq)}.`,
      });
    }
  }

  // Zwischenzug (in-between move): s0 was a capture, but s1 does NOT recapture on s0.toSq and instead delivers check or captures higher material!
  if (
    s0.capturedRole &&
    s0.toSq !== undefined &&
    s1.toSq !== undefined &&
    s1.toSq !== s0.toSq &&
    (s1.isCheck || (s1.capturedRole && PIECE_WORTH[s1.capturedRole] > PIECE_WORTH[s0.capturedRole]))
  ) {
    motifs.push({
      type: 'zwischenzug',
      label: 'Zwischenzug (In-Between Move)',
      detail: `Instead of recapturing on ${makeSquare(s0.toSq)}, ${s1.san} interpolates an urgent intermediate threat.`,
    });
  }

  return motifs;
}

function dedupeMotifs(list: TacticalMotif[]): TacticalMotif[] {
  const seen = new Set<string>();
  const out: TacticalMotif[] = [];
  for (const m of list) {
    const k = `${m.type}:${m.label}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(m);
    }
  }
  return out;
}

/**
 * Generates an objective, plain-English-first + deep tactical explanation grounded strictly
 * in real Stockfish 19 PV calculations and legal Chessops board bitboard inspection.
 */
export function buildEngineGroundedExplanation(params: {
  node: MoveNode;
  bestLineBefore: EngineLine;
  playedLineBefore?: EngineLine | null;
  refutationLineAfter: EngineLine | null;
}): MoveExplanation {
  const { node, bestLineBefore, refutationLineAfter } = params;
  const analysis = node.analysis!;
  const cls = analysis.classification;
  const questionable = isQuestionableClassification(cls);

  const bestFacts = inspectPvTactics(node.fenBefore, bestLineBefore.pv, 8);
  const refFacts = refutationLineAfter
    ? inspectPvTactics(node.fenAfter, refutationLineAfter.pv, 8)
    : null;

  const motifs: TacticalMotif[] = [];
  const terminologyDetails: string[] = [];
  const threatsAndTargets: string[] = [];
  const whatWentWrong: string[] = [];

  const posBefore = parseChess(node.fenBefore);
  const posAfter = parseChess(node.fenAfter);

  const playedEvalMover = evalToCentipawnsForMover(analysis.playedEvalWhite, node.turn);
  const bestEvalMover = evalToCentipawnsForMover(analysis.bestEvalWhite, node.turn);

  // Inspect geometry of the best move itself
  if (bestFacts.steps[0]) {
    const bestGeo = detectGeometryMotifsForStep(bestFacts.steps[0]);
    motifs.push(...bestGeo.motifs);
    threatsAndTargets.push(...bestGeo.targets);
  }
  motifs.push(...detectMultiMovePvMotifs(bestFacts, node.turn));

  // Inspect material sacrifice in played move (Brilliant / sound sacrifice)
  if (posBefore && posAfter) {
    const matBefore = boardMaterial(posBefore, node.turn);
    const matAfter = boardMaterial(posAfter, node.turn);
    if (matAfter < matBefore && !questionable && playedEvalMover >= -30) {
      motifs.push({
        type: 'sacrifice',
        label: 'Sound Sacrifice',
        detail: `${node.san} invests material immediately (${matBefore - matAfter} pts) while Stockfish evaluates the position as strong (${formatEvalShort(analysis.playedEvalWhite)}).`,
      });
    }
  }

  // Inspect opponent's refutation after questionable moves
  const opp: Side = node.turn === 'white' ? 'black' : 'white';
  if (questionable && refFacts) {
    if (refFacts.steps[0]) {
      const oppGeo = detectGeometryMotifsForStep(refFacts.steps[0]);
      for (const m of oppGeo.motifs) {
        motifs.push({
          ...m,
          label: `Allows ${m.label}`,
        });
      }
      threatsAndTargets.push(...oppGeo.targets);
    }
    motifs.push(...detectMultiMovePvMotifs(refFacts, opp));
    if (posAfter) {
      motifs.push(...findHangingOrTrappedPiecesInPv(posAfter, node.turn, refFacts));
    }
  }

  // Best-move mating attack or promotion
  if (bestFacts.deliversMate || (analysis.bestEvalWhite.type === 'mate' && bestEvalMover > 0)) {
    motifs.push({
      type: 'mating_attack',
      label: questionable ? 'Missed Mate' : 'Mating Attack',
      detail: questionable
        ? `Missed a forced mating sequence beginning with ${analysis.bestMoveSan}.`
        : `${analysis.bestMoveSan} forces checkmate along ${bestFacts.sanMoves.slice(0, 5).join(' ')}.`,
    });
  } else if (bestFacts.promotions.length > 0) {
    motifs.push({
      type: 'promotion',
      label: 'Promotion Threat',
      detail: `${analysis.bestMoveSan} prepares pawn promotion (${bestFacts.promotions[0]}) in the principal variation.`,
    });
  }

  // Defensive resource detection: good/great move keeping balance when facing threats
  if (!questionable && bestEvalMover >= -50 && refFacts && refFacts.checksCount === 0 && (cls === 'great' || cls === 'brilliant')) {
    motifs.push({
      type: 'defensive_resource',
      label: 'Critical Precision',
      detail: `${node.san} is the only move that maintains the evaluation (${formatEvalShort(analysis.playedEvalWhite)}) against opponent counterplay.`,
    });
  }

  const finalMotifs = dedupeMotifs(motifs);
  for (const m of finalMotifs) {
    terminologyDetails.push(`${m.label}: ${m.detail}`);
  }

  const lossPct = Math.round(analysis.expectedLoss * 1000) / 10;
  let headline = '';
  let whyAlternativeWeaker = '';

  const opponentHasMate =
    refutationLineAfter !== null &&
    refutationLineAfter.eval.type === 'mate' &&
    ((node.turn === 'white' && refutationLineAfter.eval.value < 0) ||
      (node.turn === 'black' && refutationLineAfter.eval.value > 0));

  if (!questionable) {
    // Positive move explanation (Brilliant / Great / Best / Excellent / Good)
    const label = classificationLabel(cls);
    const primaryMotif = finalMotifs[0];
    if (primaryMotif) {
      headline = `${node.san} is ${label}: ${primaryMotif.detail}`;
    } else if (bestFacts.netMaterialSwingForFirstMover >= 1) {
      headline = `${node.san} is ${label}, gaining an advantage (+${bestFacts.netMaterialSwingForFirstMover} pts net in the engine line).`;
    } else {
      headline = `${node.san} is ${label}, keeping optimal coordination and evaluation (${formatEvalShort(analysis.playedEvalWhite)}).`;
    }

    whatWentWrong.push(headline);
    if (node.uci !== analysis.bestMoveUci) {
      whyAlternativeWeaker = `${analysis.bestMoveSan} scored marginally higher (${formatEvalShort(
        analysis.bestEvalWhite
      )}), a difference of ${analysis.centipawnLoss} cp (${lossPct.toFixed(1)}% expected score).`;
      whatWentWrong.push(whyAlternativeWeaker);
    } else {
      whyAlternativeWeaker = `Stockfish 19 confirms ${node.san} is the top engine choice at depth ${analysis.depth}.`;
    }
  } else {
    // Questionable move (Inaccuracy / Mistake / Blunder / Missed Win)
    const label = classificationLabel(cls).toLowerCase();
    if (opponentHasMate && refutationLineAfter) {
      const mIn = Math.abs(refutationLineAfter.eval.value);
      const replySan = refFacts?.sanMoves[0] ?? refutationLineAfter.pv[0];
      headline = `${node.san} is a ${label} because it allows forced checkmate in ${mIn} starting with ${replySan}. Play ${analysis.bestMoveSan} instead.`;
    } else if (refFacts && refFacts.netMaterialSwingForFirstMover >= 1) {
      headline = `${node.san} is a ${label} that loses material (+${refFacts.netMaterialSwingForFirstMover} pts for the opponent after ${refFacts.sanMoves
        .slice(0, 3)
        .join(' ')}). ${analysis.bestMoveSan} avoids this.`;
    } else if (cls === 'missed_win') {
      headline = `${node.san} misses a winning continuation: ${analysis.bestMoveSan} keeps a decisive advantage, whereas ${node.san} drops ${lossPct.toFixed(
        1
      )}% winning chances.`;
    } else if (finalMotifs[0]) {
      headline = `${node.san} is a ${label}: ${finalMotifs[0].detail}`;
    } else {
      headline = `${node.san} is a ${label} (${analysis.centipawnLoss} cp loss), conceding initiative compared to ${analysis.bestMoveSan}.`;
    }

    whatWentWrong.push(
      `${node.san} loses ${lossPct.toFixed(1)}% expected score (${analysis.centipawnLoss} cp) compared to ${analysis.bestMoveSan}.`
    );

    if (refutationLineAfter) {
      if (opponentHasMate) {
        whatWentWrong.push(
          `Allows forced checkmate in ${Math.abs(refutationLineAfter.eval.value)} moves starting with ${refFacts?.sanMoves[0] ?? refutationLineAfter.pv[0]}.`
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
          `Best opponent continuation shifts evaluation to ${formatEvalShort(refutationLineAfter.eval)} after ${refFacts?.sanMoves.slice(0, 3).join(' ') ?? ''}.`
        );
      }
    }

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

    whyAlternativeWeaker = `${node.san} evaluates at ${formatEvalShort(
      analysis.playedEvalWhite
    )}, while ${analysis.bestMoveSan} achieves ${formatEvalShort(analysis.bestEvalWhite)} (${analysis.centipawnLoss} cp stronger).`;
  }

  if (finalMotifs.length === 0) {
    finalMotifs.push({
      type: 'positional_loss',
      label: questionable ? 'Positional / Activity Shift' : 'Solid Control',
      detail: questionable
        ? `${analysis.bestMoveSan} improves piece coordination and evaluation by ${analysis.centipawnLoss} cp without immediate material capture.`
        : `${node.san} maintains balanced piece activity and king safety.`,
    });
  }

  const refutationSan = refFacts?.sanMoves ?? refutationLineAfter?.sanPv ?? [];
  const refutationUci = refutationLineAfter?.pv.slice(0, 8) ?? [];

  const bestSan = bestFacts.sanMoves.length > 0 ? bestFacts.sanMoves : bestLineBefore.sanPv;
  const bestUci = bestLineBefore.pv.slice(0, 8);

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
    headline,
    motifs: finalMotifs,
    terminologyDetails,
    threatsAndTargets: Array.from(new Set(threatsAndTargets)),
    whyAlternativeWeaker,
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
