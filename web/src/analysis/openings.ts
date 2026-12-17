import { Chess } from 'chessops/chess';
import { INITIAL_FEN, makeFen, parseFen } from 'chessops/fen';
import { makeSanAndPlay, parseSan } from 'chessops/san';
import type { MoveNode, OpeningInfo } from '../types/chess.ts';

interface RawOpeningEntry {
  eco: string;
  name: string;
  variation?: string;
  moves: string;
}

const CANONICAL_OPENINGS: RawOpeningEntry[] = [
  // A00-A39 Flank Openings
  { eco: 'A00', name: 'Hungarian Opening', moves: '1. g3' },
  { eco: 'A00', name: 'Sokolsky Opening', moves: '1. b4' },
  { eco: 'A01', name: 'Nimzo-Larsen Attack', moves: '1. b3' },
  { eco: 'A02', name: "Bird's Opening", moves: '1. f4' },
  { eco: 'A04', name: 'Zukertort Opening', moves: '1. Nf3' },
  { eco: 'A06', name: 'Réti Opening', moves: '1. Nf3 d5' },
  { eco: 'A09', name: 'Réti Opening', variation: 'Advance Variation', moves: '1. Nf3 d5 2. c4' },
  { eco: 'A10', name: 'English Opening', moves: '1. c4' },
  { eco: 'A13', name: 'English Opening', variation: 'Agincourt Defense', moves: '1. c4 e6' },
  { eco: 'A15', name: 'English Opening', variation: 'Anglo-Indian Defense', moves: '1. c4 Nf6' },
  { eco: 'A20', name: 'English Opening', variation: 'King\'s English', moves: '1. c4 e5' },
  { eco: 'A22', name: 'English Opening', variation: 'Carls-Bremen System', moves: '1. c4 e5 2. Nc3 Nf6' },
  { eco: 'A25', name: 'English Opening', variation: 'Sicilian Reversed', moves: '1. c4 e5 2. Nc3 Nc6' },
  { eco: 'A30', name: 'English Opening', variation: 'Symmetrical', moves: '1. c4 c5' },

  // A40-A99 d4 without c4 / Indian Systems
  { eco: 'A40', name: "Queen's Pawn Game", moves: '1. d4' },
  { eco: 'A45', name: 'Trompowsky Attack', moves: '1. d4 Nf6 2. Bg5' },
  { eco: 'A46', name: 'Torre Attack', moves: '1. d4 Nf6 2. Nf3 e6 3. Bg5' },
  { eco: 'A48', name: 'London System', moves: '1. d4 Nf6 2. Nf3 g6 3. Bf4' },
  { eco: 'A50', name: 'Indian Defense', moves: '1. d4 Nf6 2. c4' },
  { eco: 'A51', name: 'Budapest Gambit', moves: '1. d4 Nf6 2. c4 e5' },
  { eco: 'A53', name: 'Old Indian Defense', moves: '1. d4 Nf6 2. c4 d6' },
  { eco: 'A57', name: 'Benko Gambit', moves: '1. d4 Nf6 2. c4 c5 3. d5 b5' },
  { eco: 'A60', name: 'Benoni Defense', moves: '1. d4 Nf6 2. c4 c5 3. d5 e6' },
  { eco: 'A70', name: 'Benoni Defense', variation: 'Classical', moves: '1. d4 Nf6 2. c4 c5 3. d5 e6 4. Nc3 exd5 5. cxd5 d6 6. e4 g6 7. Nf3' },
  { eco: 'A80', name: 'Dutch Defense', moves: '1. d4 f5' },
  { eco: 'A87', name: 'Dutch Defense', variation: 'Leningrad Variation', moves: '1. d4 f5 2. c4 Nf6 3. g3 g6 4. Bg2 Bg7' },
  { eco: 'A90', name: 'Dutch Defense', variation: 'Stonewall / Classical', moves: '1. d4 f5 2. c4 Nf6 3. g3 e6 4. Bg2' },

  // B00-B19 Semi-Open Games
  { eco: 'B00', name: "King's Pawn Opening", moves: '1. e4' },
  { eco: 'B01', name: 'Scandinavian Defense', moves: '1. e4 d5' },
  { eco: 'B01', name: 'Scandinavian Defense', variation: 'Mieses-Kotrc', moves: '1. e4 d5 2. exd5 Qxd5 3. Nc3' },
  { eco: 'B02', name: "Alekhine's Defense", moves: '1. e4 Nf6' },
  { eco: 'B06', name: 'Modern Defense', moves: '1. e4 g6' },
  { eco: 'B07', name: 'Pirc Defense', moves: '1. e4 d6 2. d4 Nf6 3. Nc3' },
  { eco: 'B10', name: 'Caro-Kann Defense', moves: '1. e4 c6' },
  { eco: 'B12', name: 'Caro-Kann Defense', variation: 'Advance Variation', moves: '1. e4 c6 2. d4 d5 3. e5' },
  { eco: 'B13', name: 'Caro-Kann Defense', variation: 'Exchange Variation', moves: '1. e4 c6 2. d4 d5 3. exd5 cxd5' },
  { eco: 'B14', name: 'Caro-Kann Defense', variation: 'Panov Attack', moves: '1. e4 c6 2. d4 d5 3. exd5 cxd5 4. c4' },
  { eco: 'B18', name: 'Caro-Kann Defense', variation: 'Classical Variation', moves: '1. e4 c6 2. d4 d5 3. Nc3 dxe4 4. Nxe4 Bf5' },

  // B20-B99 Sicilian Defense
  { eco: 'B20', name: 'Sicilian Defense', moves: '1. e4 c5' },
  { eco: 'B21', name: 'Sicilian Defense', variation: 'Smith-Morra / McDonnell', moves: '1. e4 c5 2. d4 cxd4 3. c3' },
  { eco: 'B22', name: 'Sicilian Defense', variation: 'Alapin Variation', moves: '1. e4 c5 2. c3' },
  { eco: 'B23', name: 'Sicilian Defense', variation: 'Closed Sicilian', moves: '1. e4 c5 2. Nc3' },
  { eco: 'B30', name: 'Sicilian Defense', variation: 'Rossolimo Variation', moves: '1. e4 c5 2. Nf3 Nc6 3. Bb5' },
  { eco: 'B32', name: 'Sicilian Defense', variation: 'Open', moves: '1. e4 c5 2. Nf3 Nc6 3. d4 cxd4 4. Nxd4' },
  { eco: 'B33', name: 'Sicilian Defense', variation: 'Sveshnikov Variation', moves: '1. e4 c5 2. Nf3 Nc6 3. d4 cxd4 4. Nxd4 Nf6 5. Nc3 e5' },
  { eco: 'B35', name: 'Sicilian Defense', variation: 'Accelerated Dragon', moves: '1. e4 c5 2. Nf3 Nc6 3. d4 cxd4 4. Nxd4 g6 5. Nc3 Bg7' },
  { eco: 'B40', name: 'Sicilian Defense', variation: 'Kan / Taimanov Setup', moves: '1. e4 c5 2. Nf3 e6' },
  { eco: 'B50', name: 'Sicilian Defense', variation: 'Modern', moves: '1. e4 c5 2. Nf3 d6' },
  { eco: 'B54', name: 'Sicilian Defense', variation: 'Open', moves: '1. e4 c5 2. Nf3 d6 3. d4 cxd4 4. Nxd4 Nf6 5. Nc3' },
  { eco: 'B70', name: 'Sicilian Defense', variation: 'Dragon Variation', moves: '1. e4 c5 2. Nf3 d6 3. d4 cxd4 4. Nxd4 Nf6 5. Nc3 g6' },
  { eco: 'B80', name: 'Sicilian Defense', variation: 'Scheveningen Variation', moves: '1. e4 c5 2. Nf3 d6 3. d4 cxd4 4. Nxd4 Nf6 5. Nc3 e6' },
  { eco: 'B90', name: 'Sicilian Defense', variation: 'Najdorf Variation', moves: '1. e4 c5 2. Nf3 d6 3. d4 cxd4 4. Nxd4 Nf6 5. Nc3 a6' },

  // C00-C19 French Defense
  { eco: 'C00', name: 'French Defense', moves: '1. e4 e6' },
  { eco: 'C01', name: 'French Defense', variation: 'Exchange Variation', moves: '1. e4 e6 2. d4 d5 3. exd5 exd5' },
  { eco: 'C02', name: 'French Defense', variation: 'Advance Variation', moves: '1. e4 e6 2. d4 d5 3. e5' },
  { eco: 'C03', name: 'French Defense', variation: 'Tarrasch Variation', moves: '1. e4 e6 2. d4 d5 3. Nd2' },
  { eco: 'C11', name: 'French Defense', variation: 'Classical Variation', moves: '1. e4 e6 2. d4 d5 3. Nc3 Nf6' },
  { eco: 'C15', name: 'French Defense', variation: 'Winawer Variation', moves: '1. e4 e6 2. d4 d5 3. Nc3 Bb4' },

  // C20-C59 Open Games
  { eco: 'C20', name: "King's Pawn Game", moves: '1. e4 e5' },
  { eco: 'C21', name: 'Center Game', moves: '1. e4 e5 2. d4 exd4' },
  { eco: 'C23', name: "Bishop's Opening", moves: '1. e4 e5 2. Bc4' },
  { eco: 'C25', name: 'Vienna Game', moves: '1. e4 e5 2. Nc3' },
  { eco: 'C30', name: "King's Gambit", moves: '1. e4 e5 2. f4' },
  { eco: 'C40', name: "King's Knight Opening", moves: '1. e4 e5 2. Nf3' },
  { eco: 'C41', name: 'Philidor Defense', moves: '1. e4 e5 2. Nf3 d6' },
  { eco: 'C42', name: "Petrov's Defense", moves: '1. e4 e5 2. Nf3 Nf6' },
  { eco: 'C44', name: 'Scotch Game', moves: '1. e4 e5 2. Nf3 Nc6 3. d4' },
  { eco: 'C45', name: 'Scotch Game', variation: 'Main Line', moves: '1. e4 e5 2. Nf3 Nc6 3. d4 exd4 4. Nxd4' },
  { eco: 'C46', name: 'Three Knights Opening', moves: '1. e4 e5 2. Nf3 Nc6 3. Nc3' },
  { eco: 'C47', name: 'Four Knights Game', moves: '1. e4 e5 2. Nf3 Nc6 3. Nc3 Nf6' },
  { eco: 'C50', name: 'Italian Game', moves: '1. e4 e5 2. Nf3 Nc6 3. Bc4' },
  { eco: 'C51', name: 'Evans Gambit', moves: '1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. b4' },
  { eco: 'C53', name: 'Italian Game', variation: 'Giuoco Piano', moves: '1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. c3' },
  { eco: 'C54', name: 'Italian Game', variation: 'Giuoco Pianissimo', moves: '1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. c3 Nf6 5. d3' },
  { eco: 'C55', name: 'Italian Game', variation: 'Two Knights Defense', moves: '1. e4 e5 2. Nf3 Nc6 3. Bc4 Nf6' },
  { eco: 'C57', name: 'Italian Game', variation: 'Fried Liver / Two Knights Attack', moves: '1. e4 e5 2. Nf3 Nc6 3. Bc4 Nf6 4. Ng5' },

  // C60-C99 Ruy Lopez
  { eco: 'C60', name: 'Ruy Lopez', moves: '1. e4 e5 2. Nf3 Nc6 3. Bb5' },
  { eco: 'C65', name: 'Ruy Lopez', variation: 'Berlin Defense', moves: '1. e4 e5 2. Nf3 Nc6 3. Bb5 Nf6' },
  { eco: 'C67', name: 'Ruy Lopez', variation: 'Berlin Endgame', moves: '1. e4 e5 2. Nf3 Nc6 3. Bb5 Nf6 4. O-O Nxe4' },
  { eco: 'C68', name: 'Ruy Lopez', variation: 'Exchange Variation', moves: '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Bxc6' },
  { eco: 'C70', name: 'Ruy Lopez', variation: 'Morphy Defense', moves: '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4' },
  { eco: 'C78', name: 'Ruy Lopez', variation: 'Morphy Defense · 5. O-O', moves: '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O' },
  { eco: 'C80', name: 'Ruy Lopez', variation: 'Open Defense', moves: '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Nxe4' },
  { eco: 'C84', name: 'Ruy Lopez', variation: 'Closed Defense', moves: '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7' },
  { eco: 'C88', name: 'Ruy Lopez', variation: 'Closed · Anti-Marshall / Main', moves: '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 6. Re1 b5 7. Bb3 O-O' },
  { eco: 'C89', name: 'Ruy Lopez', variation: 'Marshall Attack', moves: '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 6. Re1 b5 7. Bb3 O-O 8. c3 d5' },
  { eco: 'C92', name: 'Ruy Lopez', variation: 'Closed · Zaitsev / Chigorin Setup', moves: '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 6. Re1 b5 7. Bb3 d6 8. c3 O-O 9. h3' },
  { eco: 'C95', name: 'Ruy Lopez', variation: 'Breyer Defense', moves: '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 6. Re1 b5 7. Bb3 d6 8. c3 O-O 9. h3 Nb8' },
  { eco: 'C96', name: 'Ruy Lopez', variation: 'Chigorin Defense', moves: '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 6. Re1 b5 7. Bb3 d6 8. c3 O-O 9. h3 Na5' },

  // D00-D69 Closed & Semi-Closed d4 d5
  { eco: 'D00', name: "Queen's Pawn Game", moves: '1. d4 d5' },
  { eco: 'D02', name: 'London System', moves: '1. d4 d5 2. Nf3 Nf6 3. Bf4' },
  { eco: 'D04', name: 'Colle System', moves: '1. d4 d5 2. Nf3 Nf6 3. e3' },
  { eco: 'D06', name: "Queen's Gambit", moves: '1. d4 d5 2. c4' },
  { eco: 'D07', name: 'Chigorin Defense', moves: '1. d4 d5 2. c4 Nc6' },
  { eco: 'D10', name: 'Slav Defense', moves: '1. d4 d5 2. c4 c6' },
  { eco: 'D15', name: 'Slav Defense', variation: 'Three Knights', moves: '1. d4 d5 2. c4 c6 3. Nf3 Nf6 4. Nc3' },
  { eco: 'D20', name: "Queen's Gambit Accepted", moves: '1. d4 d5 2. c4 dxc4' },
  { eco: 'D30', name: "Queen's Gambit Declined", moves: '1. d4 d5 2. c4 e6' },
  { eco: 'D35', name: "Queen's Gambit Declined", variation: 'Exchange Variation', moves: '1. d4 d5 2. c4 e6 3. Nc3 Nf6 4. cxd5 exd5' },
  { eco: 'D37', name: "Queen's Gambit Declined", variation: 'Classical', moves: '1. d4 d5 2. c4 e6 3. Nc3 Nf6 4. Nf3' },
  { eco: 'D43', name: 'Semi-Slav Defense', moves: '1. d4 d5 2. c4 c6 3. Nf3 Nf6 4. Nc3 e6' },
  { eco: 'D46', name: 'Semi-Slav Defense', variation: 'Meran / Main Line', moves: '1. d4 d5 2. c4 c6 3. Nf3 Nf6 4. Nc3 e6 5. e3 Nbd7 6. Bd3' },

  // D70-D99 Grünfeld Defense
  { eco: 'D80', name: 'Grünfeld Defense', moves: '1. d4 Nf6 2. c4 g6 3. Nc3 d5' },
  { eco: 'D85', name: 'Grünfeld Defense', variation: 'Exchange Variation', moves: '1. d4 Nf6 2. c4 g6 3. Nc3 d5 4. cxd5 Nxd5 5. e4' },

  // E00-E99 Indian Defenses (Catalan, Nimzo, Queen's Indian, King's Indian)
  { eco: 'E00', name: 'Catalan Opening', moves: '1. d4 Nf6 2. c4 e6 3. g3' },
  { eco: 'E04', name: 'Catalan Opening', variation: 'Open Catalan', moves: '1. d4 Nf6 2. c4 e6 3. g3 d5 4. Bg2 dxc4' },
  { eco: 'E12', name: "Queen's Indian Defense", moves: '1. d4 Nf6 2. c4 e6 3. Nf3 b6' },
  { eco: 'E20', name: 'Nimzo-Indian Defense', moves: '1. d4 Nf6 2. c4 e6 3. Nc3 Bb4' },
  { eco: 'E32', name: 'Nimzo-Indian Defense', variation: 'Classical Variation', moves: '1. d4 Nf6 2. c4 e6 3. Nc3 Bb4 4. Qc2' },
  { eco: 'E46', name: 'Nimzo-Indian Defense', variation: 'Rubinstein System', moves: '1. d4 Nf6 2. c4 e6 3. Nc3 Bb4 4. e3 O-O' },
  { eco: 'E60', name: "King's Indian Defense", moves: '1. d4 Nf6 2. c4 g6' },
  { eco: 'E70', name: "King's Indian Defense", variation: 'Normal', moves: '1. d4 Nf6 2. c4 g6 3. Nc3 Bg7 4. e4' },
  { eco: 'E80', name: "King's Indian Defense", variation: 'Sämisch Variation', moves: '1. d4 Nf6 2. c4 g6 3. Nc3 Bg7 4. e4 d6 5. f3' },
  { eco: 'E90', name: "King's Indian Defense", variation: 'Classical Variation', moves: '1. d4 Nf6 2. c4 g6 3. Nc3 Bg7 4. e4 d6 5. Nf3 O-O' },
  { eco: 'E97', name: "King's Indian Defense", variation: 'Mar del Plata', moves: '1. d4 Nf6 2. c4 g6 3. Nc3 Bg7 4. e4 d6 5. Nf3 O-O 6. Be2 e5 7. O-O Nc6' },
];

interface CompiledEntry {
  eco: string;
  name: string;
  variation?: string;
  plyCount: number;
}

interface BookTransition {
  uci: string;
  san: string;
  weight: number;
  openingLabel: string;
}

function normalizeFenKey(fen: string): string {
  // Position + turn + castling rights for transposition recognition
  return fen.split(/\s+/).slice(0, 3).join(' ');
}

let cachedIndex: Map<string, CompiledEntry> | null = null;
let cachedTransitions: Map<string, Map<string, BookTransition>> | null = null;

function buildOpeningBookMaps(): {
  index: Map<string, CompiledEntry>;
  transitions: Map<string, Map<string, BookTransition>>;
} {
  if (cachedIndex && cachedTransitions) {
    return { index: cachedIndex, transitions: cachedTransitions };
  }

  const map = new Map<string, CompiledEntry>();
  const transitions = new Map<string, Map<string, BookTransition>>();
  const startSetup = parseFen(INITIAL_FEN).unwrap();

  for (const raw of CANONICAL_OPENINGS) {
    const pos = Chess.fromSetup(startSetup).unwrap();
    const tokens = raw.moves
      .replaceAll(/\d+\.+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);

    const label = raw.variation
      ? `${raw.eco} ${raw.name}: ${raw.variation}`
      : `${raw.eco} ${raw.name}`;

    let plies = 0;
    let ok = true;
    for (const sanToken of tokens) {
      const m = parseSan(pos, sanToken);
      if (!m || !pos.isLegal(m)) {
        ok = false;
        break;
      }
      const beforeKey = normalizeFenKey(makeFen(pos.toSetup()));
      const san = makeSanAndPlay(pos, m);
      const uci =
        'from' in m
          ? `${String.fromCharCode(97 + (m.from % 8))}${Math.floor(m.from / 8) + 1}${String.fromCharCode(
              97 + (m.to % 8)
            )}${Math.floor(m.to / 8) + 1}${m.promotion ? m.promotion[0] : ''}`
          : '';
      if (uci) {
        let edges = transitions.get(beforeKey);
        if (!edges) {
          edges = new Map<string, BookTransition>();
          transitions.set(beforeKey, edges);
        }
        const prev = edges.get(uci);
        if (prev) {
          prev.weight += 1;
        } else {
          edges.set(uci, { uci, san, weight: 1, openingLabel: label });
        }
      }
      plies++;
    }

    if (ok && plies > 0) {
      const key = normalizeFenKey(makeFen(pos.toSetup()));
      const existing = map.get(key);
      if (!existing || plies >= existing.plyCount) {
        map.set(key, {
          eco: raw.eco,
          name: raw.name,
          variation: raw.variation,
          plyCount: plies,
        });
      }
    }
  }

  cachedIndex = map;
  cachedTransitions = transitions;
  return { index: map, transitions };
}

function getOpeningIndex(): Map<string, CompiledEntry> {
  return buildOpeningBookMaps().index;
}

/**
 * Returns offline local opening-book candidate continuations for any reachable ECO position.
 */
export function getLocalBookMoves(fen: string): Array<{
  uci: string;
  san: string;
  weight: number;
  openingLabel: string;
}> {
  const { transitions } = buildOpeningBookMaps();
  const edges = transitions.get(normalizeFenKey(fen));
  if (!edges) return [];
  return Array.from(edges.values()).sort((a, b) => b.weight - a.weight || a.san.localeCompare(b.san));
}

export function detectOpeningByFen(fen: string): OpeningInfo | null {
  const { index } = buildOpeningBookMaps();
  const hit = index.get(normalizeFenKey(fen));
  if (!hit) return null;
  return {
    eco: hit.eco,
    name: hit.name,
    variation: hit.variation,
    matchedPly: hit.plyCount,
  };
}

/**
 * Finds the deepest recognized ECO opening along the current move path (up to ply 24).
 */
export function detectOpeningForPath(
  initialFen: string,
  pathNodes: MoveNode[]
): OpeningInfo | null {
  if (initialFen !== INITIAL_FEN) return null;
  const index = getOpeningIndex();
  let bestMatch: OpeningInfo | null = null;

  const limit = Math.min(pathNodes.length, 24);
  for (let i = 0; i < limit; i++) {
    const node = pathNodes[i];
    const hit = index.get(normalizeFenKey(node.fenAfter));
    if (hit) {
      bestMatch = {
        eco: hit.eco,
        name: hit.name,
        variation: hit.variation,
        matchedPly: i + 1,
      };
    }
  }

  return bestMatch;
}
