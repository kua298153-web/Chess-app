import type { EngineEval, EngineLine, Side, WdlTriple } from '../types/chess.ts';

export interface ParsedUciInfo {
  depth: number;
  seldepth: number;
  multipv: number;
  nodes: number;
  nps: number;
  timeMs: number;
  eval?: EngineEval;
  wdl?: WdlTriple;
  pv: string[];
  bound?: 'lowerbound' | 'upperbound';
}

export function evalFromSideToMove(
  scoreType: 'cp' | 'mate',
  rawValue: number,
  sideToMove: Side
): EngineEval {
  const sign = sideToMove === 'white' ? 1 : -1;
  return {
    type: scoreType,
    value: rawValue * sign,
  };
}

export function parseUciInfoLine(line: string, sideToMove: Side): ParsedUciInfo | null {
  if (!line.startsWith('info ')) return null;
  const tokens = line.trim().split(/\s+/);

  let depth = 0;
  let seldepth = 0;
  let multipv = 1;
  let nodes = 0;
  let nps = 0;
  let timeMs = 0;
  let evalScore: EngineEval | undefined;
  let wdl: WdlTriple | undefined;
  let pv: string[] = [];
  let bound: 'lowerbound' | 'upperbound' | undefined;

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    switch (tok) {
      case 'depth':
        depth = Number(tokens[++i] ?? 0);
        break;
      case 'seldepth':
        seldepth = Number(tokens[++i] ?? 0);
        break;
      case 'multipv':
        multipv = Number(tokens[++i] ?? 1);
        break;
      case 'nodes':
        nodes = Number(tokens[++i] ?? 0);
        break;
      case 'nps':
        nps = Number(tokens[++i] ?? 0);
        break;
      case 'time':
        timeMs = Number(tokens[++i] ?? 0);
        break;
      case 'score': {
        const kind = tokens[++i];
        const val = Number(tokens[++i] ?? 0);
        if (kind === 'cp' || kind === 'mate') {
          evalScore = evalFromSideToMove(kind, val, sideToMove);
        }
        const maybeBound = tokens[i + 1];
        if (maybeBound === 'lowerbound' || maybeBound === 'upperbound') {
          bound = maybeBound;
          i++;
        }
        break;
      }
      case 'wdl': {
        const w = Number(tokens[++i] ?? 0);
        const d = Number(tokens[++i] ?? 0);
        const l = Number(tokens[++i] ?? 0);
        if (w + d + l > 0) {
          wdl = { win: w, draw: d, loss: l };
        }
        break;
      }
      case 'pv': {
        pv = tokens.slice(i + 1);
        i = tokens.length;
        break;
      }
      default:
        break;
    }
  }

  if (!evalScore || pv.length === 0) return null;

  return {
    depth,
    seldepth: seldepth || depth,
    multipv,
    nodes,
    nps,
    timeMs,
    eval: evalScore,
    wdl,
    pv,
    bound,
  };
}

export function evalToCentipawnsForMover(ev: EngineEval, mover: Side): number {
  const whiteSign = mover === 'white' ? 1 : -1;
  const v = ev.value * whiteSign;
  if (ev.type === 'cp') return v;
  return v > 0 ? 10000 - Math.min(v, 99) * 50 : -10000 - Math.max(v, -99) * 50;
}

/**
 * Fallback expected score (0..1) from mover perspective when Stockfish did not emit WDL
 * (e.g., immediate mate-in-0 or shallow terminal node).
 */
export function evalToFallbackWdlMover(ev: EngineEval, mover: Side): WdlTriple {
  const whiteSign = mover === 'white' ? 1 : -1;
  const v = ev.value * whiteSign;
  if (ev.type === 'mate') {
    if (v > 0) return { win: 1000, draw: 0, loss: 0 };
    if (v < 0) return { win: 0, draw: 0, loss: 1000 };
    return { win: 0, draw: 1000, loss: 0 };
  }
  // Lichess-style logistic win expectancy approximation as fallback only
  const winProb = 1 / (1 + Math.exp(-0.00368208 * v));
  const win = Math.round(winProb * 1000);
  const loss = 1000 - win;
  return { win, draw: 0, loss };
}

export function formatEvalShort(ev: EngineEval): string {
  if (ev.type === 'mate') {
    if (ev.value === 0) return '#';
    return ev.value > 0 ? `M${ev.value}` : `-M${Math.abs(ev.value)}`;
  }
  const pawns = ev.value / 100;
  const prefix = pawns > 0 ? '+' : '';
  return `${prefix}${pawns.toFixed(2)}`;
}

export function evalToWhiteBarPercent(ev: EngineEval): number {
  if (ev.type === 'mate') {
    return ev.value >= 0 ? 97 : 3;
  }
  // Smooth tanh curve clamped to [4%, 96%]
  const clamped = Math.max(-1200, Math.min(1200, ev.value));
  const ratio = 0.5 + 0.46 * Math.tanh(clamped / 420);
  return Math.max(4, Math.min(96, Math.round(ratio * 1000) / 10));
}

export function toEngineLine(info: ParsedUciInfo, sanPv: string[]): EngineLine {
  return {
    multipv: info.multipv,
    depth: info.depth,
    seldepth: info.seldepth,
    nodes: info.nodes,
    nps: info.nps,
    timeMs: info.timeMs,
    eval: info.eval!,
    wdl: info.wdl,
    pv: info.pv,
    sanPv,
  };
}
