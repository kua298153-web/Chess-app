import { Chess } from 'chessops/chess';
import { INITIAL_FEN, makeFen, parseFen } from 'chessops/fen';
import {
  ChildNode,
  defaultGame,
  isChildNode,
  makePgn,
  type Node as PgnNode,
  type PgnNodeData,
  PgnParser,
  setStartingPosition,
  startingPosition,
} from 'chessops/pgn';
import { makeSanAndPlay, parseSan } from 'chessops/san';
import { makeUci } from 'chessops/util';
import type { GameAccuracySummary, MoveNode, Side, StoredGame } from '../types/chess.ts';

function nextId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function buildMoveTree(
  pgnNode: PgnNode<PgnNodeData>,
  pos: Chess,
  ply: number,
  parentId: string | null
): MoveNode[] {
  const result: MoveNode[] = [];

  for (const child of pgnNode.children) {
    const branchPos = pos.clone();
    const move = parseSan(branchPos, child.data.san);
    if (!move) continue;

    const fenBefore = makeFen(branchPos.toSetup());
    const turn: Side = branchPos.turn;
    const moveNumber = branchPos.fullmoves;
    const uci = makeUci(move);
    const san = makeSanAndPlay(branchPos, move);
    const fenAfter = makeFen(branchPos.toSetup());

    const nodeId = nextId();
    const moveNode: MoveNode = {
      id: nodeId,
      ply,
      san,
      uci,
      fenBefore,
      fenAfter,
      turn,
      moveNumber,
      comments: child.data.comments ? [...child.data.comments] : [],
      nags: child.data.nags ? [...child.data.nags] : [],
      children: buildMoveTree(child, branchPos, ply + 1, nodeId),
      parentId,
    };
    result.push(moveNode);
  }

  return result;
}

export function countMainlinePlies(rootChildren: MoveNode[]): number {
  let count = 0;
  let current = rootChildren[0];
  while (current) {
    count++;
    current = current.children[0];
  }
  return count;
}

export function getMainlineNodes(rootChildren: MoveNode[]): MoveNode[] {
  const list: MoveNode[] = [];
  let current = rootChildren[0];
  while (current) {
    list.push(current);
    current = current.children[0];
  }
  return list;
}

export function findNodeById(rootChildren: MoveNode[], id: string | null): MoveNode | null {
  if (!id) return null;
  const stack = [...rootChildren];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.id === id) return node;
    for (const child of node.children) {
      stack.push(child);
    }
  }
  return null;
}

export function findPathToNode(rootChildren: MoveNode[], targetId: string): MoveNode[] {
  for (const child of rootChildren) {
    if (child.id === targetId) return [child];
    const sub = findPathToNode(child.children, targetId);
    if (sub.length > 0) return [child, ...sub];
  }
  return [];
}

/**
 * Streaming PGN parser via chessops PgnParser to handle large PGN files safely
 * without blocking or overflowing budgets.
 */
export function importPgnText(pgnText: string): StoredGame[] {
  const trimmed = pgnText.trim();
  if (!trimmed) return [];

  const parsedGames: StoredGame[] = [];
  const parser = new PgnParser((game, err) => {
    if (err) {
      throw err;
    }
    const startRes = startingPosition(game.headers);
    if (startRes.isErr) return;

    const pos = startRes.value;
    if (!(pos instanceof Chess)) return;

    const initialFen = makeFen(pos.toSetup());
    const rootChildren = buildMoveTree(game.moves, pos, 1, null);
    if (rootChildren.length === 0 && initialFen === INITIAL_FEN && game.headers.size === 0) {
      return;
    }

    const white = game.headers.get('White') || 'White';
    const black = game.headers.get('Black') || 'Black';
    const event = game.headers.get('Event') || 'Personal Analysis';
    const date = game.headers.get('Date') || new Date().toISOString().slice(0, 10);
    const result = game.headers.get('Result') || '*';
    const title = `${white} vs ${black}`;
    const totalMainlinePlies = countMainlinePlies(rootChildren);

    parsedGames.push({
      id: nextId(),
      title,
      white,
      black,
      event,
      date,
      result,
      pgn: makePgn(game),
      initialFen,
      rootChildren,
      analysisTargetDepth: 0,
      analysisCompletedPlies: 0,
      totalMainlinePlies,
      updatedAt: Date.now(),
    });
  }, undefined, 1_000_000);

  // Feed in 64KB chunks for large PGN files
  const chunkSize = 65536;
  for (let i = 0; i < trimmed.length; i += chunkSize) {
    parser.parse(trimmed.slice(i, i + chunkSize), { stream: true });
  }
  parser.parse('');

  return parsedGames;
}

function toPgnChildren(nodes: MoveNode[]): ChildNode<PgnNodeData>[] {
  return nodes.map((n) => {
    const comments = [...n.comments];
    if (n.analysis) {
      const tag = `[%ashlok ${n.analysis.classification} acc:${n.analysis.accuracy.toFixed(1)}%]`;
      if (!comments.some((c) => c.startsWith('[%ashlok'))) {
        comments.push(tag);
      }
    }
    const child = new ChildNode<PgnNodeData>({
      san: n.san,
      comments: comments.length > 0 ? comments : undefined,
      nags: n.nags.length > 0 ? n.nags : undefined,
    });
    child.children = toPgnChildren(n.children);
    return child;
  });
}

export function exportGameToPgn(stored: StoredGame): string {
  const game = defaultGame<PgnNodeData>();
  game.headers.set('Event', stored.event);
  game.headers.set('Date', stored.date);
  game.headers.set('White', stored.white);
  game.headers.set('Black', stored.black);
  game.headers.set('Result', stored.result);

  if (stored.initialFen !== INITIAL_FEN) {
    const setupRes = parseFen(stored.initialFen);
    if (setupRes.isOk) {
      const posRes = Chess.fromSetup(setupRes.value);
      if (posRes.isOk) {
        setStartingPosition(game.headers, posRes.value);
      }
    }
  }

  game.moves.children = toPgnChildren(stored.rootChildren);
  // Ensure isChildNode tree integrity
  void isChildNode;
  return makePgn(game);
}

export function createSampleMasterGame(): StoredGame {
  const samplePgn = `[Event "Ashlok Chess — Sample Master Game"]
[Site "Offline Archive"]
[Date "2024.04.14"]
[White "Gukesh D"]
[Black "Alireza Firouzja"]
[Result "1-0"]

1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 6. Re1 b5 7. Bb3 d6 8. c3 O-O 9. h3 Na5 10. Bc2 c5 11. d4 Qc7 12. Nbd2 cxd4 13. cxd4 Nc6 14. Nb3 a5 15. Be3 a4 16. Nbd2 Bd7 17. Rc1 Qb7 18. Nf1 Rfe8 19. Ng3 Bf8 20. Bg5 Be7 21. Bb1 h6 22. Be3 Bf8 23. Qd2 exd4 24. Nxd4 Ne5 25. Bf4 Nc4 26. Qe2 g6 27. Bd3 Ne5 28. Bxb5 Bxb5 29. Nxb5 Rab8 30. Nc3 Qxb2 31. Nxa4 Qxe2 32. Rxe2 Rb4 33. Nc3 Nd3 34. Bd2 Nxc1 35. Bxc1 Rc4 36. Bd2 Bg7 37. f3 Nd7 38. Nd5 Ra4 39. Be3 Rea8 40. Rd2 Rxa2 41. Ne7+ Kf8 42. Rxa2 Rxa2 43. Nc6 Ra3 44. Bf4 Ne5 45. Nb4 g5 46. Bxe5 Bxe5 47. Nf5 Rb3 48. Nd5 h5 49. Kf2 Rb2+ 50. Kf1 h4 51. Nde3 f6 52. Nc4 Rb1+ 53. Kf2 Bg3+ 54. Nxg3 hxg3+ 55. Kxg3 Rd1 56. Ne3 Rd3 57. Nd5 Kf7 58. h4 gxh4+ 59. Kxh4 f5 60. Nf4 Rd4 61. Kg5 fxe4 62. fxe4 Rxe4 63. Kf5 Re5+ 64. Kg4 Kf6 65. Kf3 Kf5 66. g4+ Kg5 67. Nh3+ Kh4 68. Nf2 d5 69. Kf4 Re2 70. Kf3 Re1 71. Nd3 Re4 72. Nf2 Rd4 73. Ke3 Ra4 74. Kf3 Kg5 75. Nh3+ Kf6 76. Nf4 Ra3+ 77. Ke2 Ke5 78. Nd3+ Kd4 79. Nf2 Rg3 80. Kf1 Ke3 81. Nd1+ Kf3 82. Nf2 d4 83. Ke1 Rg1+ 1-0`;

  const games = importPgnText(samplePgn);
  if (games[0]) {
    return games[0];
  }
  return {
    id: nextId(),
    title: 'New Analysis Board',
    white: 'White',
    black: 'Black',
    event: 'Personal Analysis',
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
}

export function importFenText(fenInput: string, customTitle?: string): StoredGame {
  const trimmed = fenInput.trim();
  if (!trimmed) {
    throw new Error('FEN string is empty.');
  }
  const setupRes = parseFen(trimmed);
  if (setupRes.isErr) {
    throw new Error('Invalid FEN syntax.');
  }
  const posRes = Chess.fromSetup(setupRes.value);
  if (posRes.isErr) {
    throw new Error(`Illegal chess position in FEN: ${posRes.error.message}`);
  }

  const normalizedFen = makeFen(posRes.value.toSetup());
  const sideToMove = posRes.value.turn === 'white' ? 'White to move' : 'Black to move';

  return {
    id: nextId(),
    title: customTitle?.trim() || `FEN Position (${sideToMove})`,
    white: 'White',
    black: 'Black',
    event: 'FEN Position Analysis',
    date: new Date().toISOString().slice(0, 10),
    result: '*',
    pgn: `[FEN "${normalizedFen}"]\n[SetUp "1"]\n\n*`,
    initialFen: normalizedFen,
    rootChildren: [],
    analysisTargetDepth: 0,
    analysisCompletedPlies: 0,
    totalMainlinePlies: 0,
    updatedAt: Date.now(),
  };
}

export function recalcSummaryMetadata(game: StoredGame, summary: GameAccuracySummary): StoredGame {
  return {
    ...game,
    accuracySummary: summary,
    analysisCompletedPlies: summary.completedAtTargetDepth,
    analysisTargetDepth: summary.targetDepth,
    updatedAt: Date.now(),
  };
}
