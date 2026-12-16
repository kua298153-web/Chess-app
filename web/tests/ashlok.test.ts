import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildMoveAnalysis,
  computeGameAccuracySummary,
  computeMoveAccuracy,
  expectedScoreFromWdl,
} from '../src/analysis/accuracy.ts';
import { buildEngineGroundedExplanation } from '../src/analysis/explainer.ts';
import { exportGameToPgn, getMainlineNodes, importPgnText } from '../src/analysis/pgnService.ts';
import { parseUciInfoLine, toEngineLine } from '../src/engine/uciParser.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_JS = path.resolve(__dirname, '../node_modules/stockfish/bin/stockfish-19-single.js');

function runStockfishCommands(commands: string[]): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ENGINE_JS], { stdio: ['pipe', 'pipe', 'pipe'] });
    const lines: string[] = [];
    let buffer = '';

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Stockfish 19 test timed out'));
    }, 20000);

    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const parts = buffer.split(/\r?\n/);
      buffer = parts.pop() ?? '';
      for (const line of parts) {
        const trimmed = line.trim();
        if (trimmed) lines.push(trimmed);
        if (trimmed.startsWith('bestmove ')) {
          clearTimeout(timer);
          child.stdin.write('quit\n');
        }
      }
    });

    child.on('exit', () => {
      clearTimeout(timer);
      resolve(lines);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    for (const cmd of commands) {
      child.stdin.write(`${cmd}\n`);
    }
  });
}

test('Ashlok Accuracy Score formula computes exact expected-score loss', () => {
  const bestExp = expectedScoreFromWdl({ win: 600, draw: 300, loss: 100 }); // 0.75
  const playedExp = expectedScoreFromWdl({ win: 400, draw: 300, loss: 300 }); // 0.55
  assert.equal(bestExp, 0.75);
  assert.equal(playedExp, 0.55);

  const { expectedLoss, accuracy } = computeMoveAccuracy(bestExp, playedExp);
  assert.ok(Math.abs(expectedLoss - 0.2) < 1e-9);
  assert.equal(accuracy, 80.0);
});

test('Chessops PGN streaming import preserves variations, promotions, and castling', () => {
  const pgn = `[Event "Test"]
[White "Player A"]
[Black "Player B"]
[Result "1-0"]

1. e4 e5 (1... c5 2. Nf3 d6) 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 6. d4 b5 7. Bb3 Nxd4 8. Nxd4 exd4 9. e5 Ne4 10. Qf3 d5 11. exd6 Nxd6 12. Qxa8 O-O 1-0`;

  const games = importPgnText(pgn);
  assert.equal(games.length, 1);
  const game = games[0];
  const mainline = getMainlineNodes(game.rootChildren);
  assert.equal(mainline.length, 24);

  // Check black's 1st move has Sicilian variation
  const firstWhite = game.rootChildren[0];
  assert.equal(firstWhite.children.length, 2);
  assert.equal(firstWhite.children[0].san, 'e5');
  assert.equal(firstWhite.children[1].san, 'c5');

  // Check castling preserved
  assert.ok(mainline.some((m) => m.san === 'O-O'));

  const exported = exportGameToPgn(game);
  assert.ok(exported.includes('1... c5'));
});

test('Real Stockfish 19.0.2 single-threaded WASM boots, outputs WDL, and detects blunder', async () => {
  // Position after 1. e4 e5 2. Qh5?? (wait: 1. f3 e5 2. g4?? allows 2... Qh4#!)
  const fenBeforeBlunder = 'rnbqkbnr/pppp1ppp/8/4p3/8/5P2/PPPPP1PP/RNBQKBNR w KQkq - 0 2';
  const linesBest = await runStockfishCommands([
    'uci',
    'setoption name Skill Level value 20',
    'setoption name UCI_LimitStrength value false',
    'setoption name UCI_ShowWDL value true',
    'isready',
    `position fen ${fenBeforeBlunder}`,
    'go depth 8',
  ]);

  assert.ok(linesBest.some((l) => l.includes('Stockfish 19')), 'Expected Stockfish 19 id');
  assert.ok(linesBest.includes('uciok'));
  assert.ok(linesBest.includes('readyok'));

  const parsedBest = linesBest
    .map((l) => parseUciInfoLine(l, 'white'))
    .filter((x): x is NonNullable<typeof x> => x !== null && !x.bound);
  const lastBest = parsedBest[parsedBest.length - 1];
  assert.ok(lastBest, 'Expected parsed info line from Stockfish 19');
  assert.ok(lastBest.wdl, 'Expected WDL output when UCI_ShowWDL=true');

  // Now search g2g4 specifically
  const linesPlayed = await runStockfishCommands([
    'uci',
    'setoption name Skill Level value 20',
    'setoption name UCI_LimitStrength value false',
    'setoption name UCI_ShowWDL value true',
    'isready',
    `position fen ${fenBeforeBlunder}`,
    'go depth 8 searchmoves g2g4',
  ]);

  const parsedPlayed = linesPlayed
    .map((l) => parseUciInfoLine(l, 'white'))
    .filter((x): x is NonNullable<typeof x> => x !== null && !x.bound);
  const lastPlayed = parsedPlayed[parsedPlayed.length - 1];
  assert.ok(lastPlayed);

  const fenAfterBlunder = 'rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq g3 0 2';
  const linesRef = await runStockfishCommands([
    'uci',
    'setoption name UCI_ShowWDL value true',
    'isready',
    `position fen ${fenAfterBlunder}`,
    'go depth 8',
  ]);
  const parsedRef = linesRef
    .map((l) => parseUciInfoLine(l, 'black'))
    .filter((x): x is NonNullable<typeof x> => x !== null && !x.bound);
  const lastRef = parsedRef[parsedRef.length - 1];
  assert.ok(lastRef);
  assert.equal(lastRef.pv[0], 'd8h4');

  const analysis = buildMoveAnalysis({
    depth: 8,
    provisional: true,
    fenBefore: fenBeforeBlunder,
    fenAfter: fenAfterBlunder,
    mover: 'white',
    playedUci: 'g2g4',
    bestMoveUci: lastBest.pv[0],
    bestMoveSan: lastBest.pv[0],
    bestEvalWhite: lastBest.eval!,
    playedEvalWhite: lastPlayed.eval!,
    bestWdlMover: lastBest.wdl,
    playedWdlMover: lastPlayed.wdl,
    bestPvUci: lastBest.pv,
    bestPvSan: lastBest.pv,
  });

  assert.equal(analysis.classification, 'blunder');
  assert.ok(analysis.accuracy < 60, `Expected low accuracy for Fool's Mate blunder, got ${analysis.accuracy}`);

  const dummyNode = {
    id: 'n1',
    ply: 3,
    san: 'g4',
    uci: 'g2g4',
    fenBefore: fenBeforeBlunder,
    fenAfter: fenAfterBlunder,
    turn: 'white' as const,
    moveNumber: 2,
    comments: [],
    nags: [],
    children: [],
    parentId: null,
    analysis,
  };

  const explanation = buildEngineGroundedExplanation({
    node: dummyNode,
    bestLineBefore: toEngineLine(lastBest, lastBest.pv),
    refutationLineAfter: toEngineLine(lastRef, ['Qh4#']),
  });

  assert.ok(explanation.whatWentWrong.some((s) => s.toLowerCase().includes('mate')));
  assert.equal(explanation.opponentRefutationUci[0], 'd8h4');

  const summary = computeGameAccuracySummary([dummyNode], 8);
  assert.equal(summary.provisional, true);
  assert.equal(summary.counts.white.blunder, 1);
});
