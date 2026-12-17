import { Chess } from 'chessops/chess';
import { parseFen } from 'chessops/fen';
import { makeSan } from 'chessops/san';
import { parseUci } from 'chessops/util';
import type { FixedSearchOptions, FixedSearchResult } from '../engine/EngineManager.ts';
import type { MoveAnalysis, MoveExplanation, MoveNode, StoredGame } from '../types/chess.ts';
import { buildMoveAnalysis, computeGameAccuracySummary } from './accuracy.ts';
import { buildEngineGroundedExplanation } from './explainer.ts';
import { getMainlineNodes, recalcSummaryMetadata } from './pgnService.ts';
import { saveGameToDb } from '../storage/db.ts';

export const PASS_DEPTHS = [10, 14, 18] as const;
export const SUFFICIENT_DEPTH = 14;

export interface SearchEnginePort {
  ensureReady(forceReverify?: boolean): Promise<void>;
  searchFixed(fen: string, options: FixedSearchOptions): Promise<FixedSearchResult>;
}

function uciToSan(fen: string, uci: string): string {
  if (!uci) return '';
  const setup = parseFen(fen);
  if (setup.isErr) return uci;
  const pos = Chess.fromSetup(setup.value);
  if (pos.isErr) return uci;
  const move = parseUci(uci);
  if (!move || !pos.value.isLegal(move)) return uci;
  return makeSan(pos.value, move);
}

export function countCompletedAtDepth(mainline: MoveNode[], depth: number): number {
  let count = 0;
  for (const node of mainline) {
    if (node.analysis && node.analysis.depth >= depth) {
      count++;
    }
  }
  return count;
}

export interface AnalysisButtonState {
  primaryLabel: string;
  primaryTargetDepth: number;
  showDeepen: boolean;
}

export function getAnalysisButtonState(
  game: StoredGame | undefined,
  isRunning: boolean
): AnalysisButtonState {
  if (isRunning) {
    return {
      primaryLabel: 'Pause Analysis',
      primaryTargetDepth: game?.analysisTargetDepth || 14,
      showDeepen: false,
    };
  }

  const total = game?.totalMainlinePlies ?? 0;
  const target = game?.analysisTargetDepth ?? 0;
  const mainline = game ? getMainlineNodes(game.rootChildren) : [];
  const doneAtTarget = target > 0 ? countCompletedAtDepth(mainline, target) : 0;
  const anyAnalyzed = mainline.filter((n) => Boolean(n.analysis)).length;

  if (total > 0 && target > 0 && doneAtTarget < total && (doneAtTarget > 0 || anyAnalyzed > 0)) {
    return {
      primaryLabel: `Resume d${target} (${doneAtTarget}/${total})`,
      primaryTargetDepth: target,
      showDeepen: false,
    };
  }

  if (total > 0 && doneAtTarget >= total && target >= 14) {
    return {
      primaryLabel: `Analyzed d${target}`,
      primaryTargetDepth: target,
      showDeepen: target < 18,
    };
  }

  return {
    primaryLabel: 'Analyze Game',
    primaryTargetDepth: 14,
    showDeepen: false,
  };
}

export interface FullGameAnalysisCallbacks {
  onProgress: (
    updatedGame: StoredGame,
    completedAtPass: number,
    totalPlies: number,
    passDepth: number
  ) => void;
  onComplete: (updatedGame: StoredGame) => void;
  onError: (err: Error) => void;
  persistGame?: (game: StoredGame) => Promise<void>;
}

async function defaultPersist(game: StoredGame): Promise<void> {
  if (typeof indexedDB !== 'undefined') {
    await saveGameToDb(game);
  }
}

export async function runProgressiveFullGameAnalysis(
  engine: SearchEnginePort,
  game: StoredGame,
  targetMaxDepth: number,
  signal: AbortSignal,
  callbacks: FullGameAnalysisCallbacks
): Promise<void> {
  const persist = callbacks.persistGame ?? defaultPersist;

  try {
    await engine.ensureReady();
    const mainline = getMainlineNodes(game.rootChildren);
    if (mainline.length === 0) {
      callbacks.onComplete(game);
      return;
    }

    const passes = PASS_DEPTHS.filter((d) => d <= targetMaxDepth);
    if (!passes.includes(targetMaxDepth as 10 | 14 | 18)) {
      passes.push(targetMaxDepth as 10 | 14 | 18);
    }

    // Immediately record the requested target depth and actual moves completed at that depth
    let workingGame = recalcSummaryMetadata(
      game,
      computeGameAccuracySummary(mainline, targetMaxDepth)
    );
    await persist(workingGame);

    for (const passDepth of passes) {
      if (signal.aborted) break;

      // Skip passes that have already been completed for every move
      const remainingInPass = mainline.some(
        (node) => !(node.analysis && node.analysis.depth >= passDepth)
      );
      if (!remainingInPass) {
        continue;
      }

      for (let idx = 0; idx < mainline.length; idx++) {
        if (signal.aborted) break;
        const node = mainline[idx];

        // Resume support: skip nodes already analyzed at >= passDepth
        if (node.analysis && node.analysis.depth >= passDepth) {
          continue;
        }

        const beforeResult = await engine.searchFixed(node.fenBefore, {
          depth: passDepth,
          multiPv: 2,
          signal,
        });

        if (signal.aborted) break;

        const bestLine = beforeResult.lines[0];
        if (!bestLine) continue;

        const bestMoveUci = bestLine.pv[0] || beforeResult.bestmove;
        const bestMoveSan = uciToSan(node.fenBefore, bestMoveUci);
        const secondBestLine = beforeResult.lines[1];

        let playedEvalWhite = bestLine.eval;
        let playedWdlMover = bestLine.wdl;

        if (node.uci !== bestMoveUci) {
          // Comparable search condition: exact same fenBefore & passDepth restricted to played move
          const playedResult = await engine.searchFixed(node.fenBefore, {
            depth: passDepth,
            multiPv: 1,
            searchMoves: [node.uci],
            signal,
          });
          if (signal.aborted) break;
          const playedLine = playedResult.lines[0];
          if (playedLine) {
            playedEvalWhite = playedLine.eval;
            playedWdlMover = playedLine.wdl;
          }
        }

        const existingExplanation = node.analysis?.explanation;
        node.analysis = buildMoveAnalysis({
          depth: passDepth,
          provisional: passDepth < SUFFICIENT_DEPTH,
          fenBefore: node.fenBefore,
          fenAfter: node.fenAfter,
          mover: node.turn,
          playedUci: node.uci,
          bestMoveUci,
          bestMoveSan,
          bestEvalWhite: bestLine.eval,
          playedEvalWhite,
          bestWdlMover: bestLine.wdl,
          playedWdlMover,
          secondBestWdlMover: secondBestLine?.wdl,
          bestPvUci: bestLine.pv,
          bestPvSan: bestLine.sanPv,
        });

        if (existingExplanation && existingExplanation.depth >= passDepth) {
          node.analysis.explanation = existingExplanation;
        }

        const summary = computeGameAccuracySummary(mainline, targetMaxDepth);
        workingGame = recalcSummaryMetadata(workingGame, summary);

        await persist(workingGame);
        const completedAtPass = countCompletedAtDepth(mainline, passDepth);
        callbacks.onProgress(workingGame, completedAtPass, mainline.length, passDepth);
      }
    }

    if (!signal.aborted) {
      callbacks.onComplete(workingGame);
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return;
    }
    callbacks.onError(err instanceof Error ? err : new Error(String(err)));
  }
}

export interface ExplainMoveResult {
  explanation: MoveExplanation;
  analysis: MoveAnalysis;
}

export async function generateMoveExplanation(
  engine: SearchEnginePort,
  node: MoveNode,
  signal?: AbortSignal
): Promise<MoveExplanation> {
  await engine.ensureReady();
  const explainDepth = Math.max(15, node.analysis?.depth ?? 15);

  const beforeRes = await engine.searchFixed(node.fenBefore, {
    depth: explainDepth,
    multiPv: 2,
    signal,
  });

  const bestLine = beforeRes.lines[0];
  if (!bestLine) {
    throw new Error('Engine could not compute best line for this position.');
  }

  const bestMoveUci = bestLine.pv[0] || beforeRes.bestmove;
  const bestMoveSan = uciToSan(node.fenBefore, bestMoveUci);

  // Recalculate played move under comparable search conditions at explainDepth
  let playedLine = bestLine;
  if (node.uci !== bestMoveUci) {
    const playedRes = await engine.searchFixed(node.fenBefore, {
      depth: explainDepth,
      multiPv: 1,
      searchMoves: [node.uci],
      signal,
    });
    if (playedRes.lines[0]) {
      playedLine = playedRes.lines[0];
    }
  }

  // Update node.analysis BEFORE building explanation so score, best move, classification,
  // and displayed variations reflect the exact same explainDepth calculation
  node.analysis = buildMoveAnalysis({
    depth: explainDepth,
    provisional: explainDepth < SUFFICIENT_DEPTH,
    fenBefore: node.fenBefore,
    fenAfter: node.fenAfter,
    mover: node.turn,
    playedUci: node.uci,
    bestMoveUci,
    bestMoveSan,
    bestEvalWhite: bestLine.eval,
    playedEvalWhite: playedLine.eval,
    bestWdlMover: bestLine.wdl,
    playedWdlMover: playedLine.wdl,
    secondBestWdlMover: beforeRes.lines[1]?.wdl,
    bestPvUci: bestLine.pv,
    bestPvSan: bestLine.sanPv,
  });

  // Check if fenAfter is already terminal (mate or stalemate)
  const setupAfter = parseFen(node.fenAfter);
  let refutationLine = null;
  if (setupAfter.isOk) {
    const posAfter = Chess.fromSetup(setupAfter.value);
    if (posAfter.isOk && !posAfter.value.isEnd()) {
      const afterRes = await engine.searchFixed(node.fenAfter, {
        depth: explainDepth,
        multiPv: 1,
        signal,
      });
      refutationLine = afterRes.lines[0] ?? null;
    }
  }

  const explanation = buildEngineGroundedExplanation({
    node,
    bestLineBefore: bestLine,
    playedLineBefore: playedLine,
    refutationLineAfter: refutationLine,
  });

  node.analysis.explanation = explanation;
  return explanation;
}
