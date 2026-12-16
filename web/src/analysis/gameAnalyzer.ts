import { Chess } from 'chessops/chess';
import { parseFen } from 'chessops/fen';
import { makeSan } from 'chessops/san';
import { parseUci } from 'chessops/util';
import type { EngineManager } from '../engine/EngineManager.ts';
import type { MoveExplanation, MoveNode, StoredGame } from '../types/chess.ts';
import { buildMoveAnalysis, computeGameAccuracySummary } from './accuracy.ts';
import { buildEngineGroundedExplanation } from './explainer.ts';
import { getMainlineNodes, recalcSummaryMetadata } from './pgnService.ts';
import { saveGameToDb } from '../storage/db.ts';

export const PASS_DEPTHS = [10, 14, 18] as const;
export const SUFFICIENT_DEPTH = 14;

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

export interface FullGameAnalysisCallbacks {
  onProgress: (updatedGame: StoredGame, currentPly: number, totalPlies: number, passDepth: number) => void;
  onComplete: (updatedGame: StoredGame) => void;
  onError: (err: Error) => void;
}

export async function runProgressiveFullGameAnalysis(
  engine: EngineManager,
  game: StoredGame,
  targetMaxDepth: number,
  signal: AbortSignal,
  callbacks: FullGameAnalysisCallbacks
): Promise<void> {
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

    let workingGame = game;

    for (const passDepth of passes) {
      if (signal.aborted) break;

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

        const summary = computeGameAccuracySummary(mainline, passDepth);
        workingGame = recalcSummaryMetadata(workingGame, summary);

        await saveGameToDb(workingGame);
        callbacks.onProgress(workingGame, idx + 1, mainline.length, passDepth);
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

export async function generateMoveExplanation(
  engine: EngineManager,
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

  // Also ensure node.analysis exists if user clicked Explain right after shallow analysis
  if (!node.analysis) {
    const playedRes = await engine.searchFixed(node.fenBefore, {
      depth: explainDepth,
      multiPv: 1,
      searchMoves: [node.uci],
      signal,
    });
    const playedLine = playedRes.lines[0];
    const bestMoveUci = bestLine.pv[0] || beforeRes.bestmove;
    node.analysis = buildMoveAnalysis({
      depth: explainDepth,
      provisional: false,
      fenBefore: node.fenBefore,
      fenAfter: node.fenAfter,
      mover: node.turn,
      playedUci: node.uci,
      bestMoveUci,
      bestMoveSan: uciToSan(node.fenBefore, bestMoveUci),
      bestEvalWhite: bestLine.eval,
      playedEvalWhite: playedLine?.eval ?? bestLine.eval,
      bestWdlMover: bestLine.wdl,
      playedWdlMover: playedLine?.wdl,
      secondBestWdlMover: beforeRes.lines[1]?.wdl,
      bestPvUci: bestLine.pv,
      bestPvSan: bestLine.sanPv,
    });
  }

  const explanation = buildEngineGroundedExplanation({
    node,
    bestLineBefore: bestLine,
    refutationLineAfter: refutationLine,
  });

  node.analysis.explanation = explanation;
  return explanation;
}
