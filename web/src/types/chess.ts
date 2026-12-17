export type Side = 'white' | 'black';

export type MoveClassification =
  | 'brilliant'
  | 'great'
  | 'best'
  | 'excellent'
  | 'good'
  | 'inaccuracy'
  | 'mistake'
  | 'blunder'
  | 'missed_win';

export type TacticalMotifType =
  | 'fork'
  | 'pin'
  | 'skewer'
  | 'discovered_attack'
  | 'discovered_check'
  | 'sacrifice'
  | 'mating_attack'
  | 'hanging_piece'
  | 'deflection'
  | 'removing_defender'
  | 'zwischenzug'
  | 'interference'
  | 'trapped_piece'
  | 'promotion'
  | 'defensive_resource'
  | 'counterattack'
  | 'positional_loss';

export interface TacticalMotif {
  type: TacticalMotifType;
  label: string;
  detail: string;
}

export interface OpeningInfo {
  eco: string;
  name: string;
  variation?: string;
  matchedPly: number;
}

export type BoardThemeId =
  | 'ivory_walnut'
  | 'classic_wood'
  | 'emerald_linen'
  | 'ocean_slate';

export type PieceThemeId = 'chessnut' | 'cburnett';

export type PlayStrengthPreset =
  | 'max'
  | 'club_1800'
  | 'casual_1400'
  | 'beginner_1000';

export interface WdlTriple {
  /** Permille 0..1000 */
  win: number;
  /** Permille 0..1000 */
  draw: number;
  /** Permille 0..1000 */
  loss: number;
}

export interface EngineEval {
  type: 'cp' | 'mate';
  /** Normalized to White's perspective (+ = White better, - = Black better) */
  value: number;
}

export interface EngineLine {
  multipv: number;
  depth: number;
  seldepth: number;
  nodes: number;
  nps: number;
  timeMs: number;
  /** Normalized to White's perspective */
  eval: EngineEval;
  /** Raw WDL from side-to-move's perspective as reported by Stockfish UCI_ShowWDL */
  wdl?: WdlTriple;
  pv: string[];
  sanPv: string[];
}

export type EngineStatus =
  | 'uninitialized'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'analyzing'
  | 'thinking'
  | 'error';

export interface EngineTelemetry {
  status: EngineStatus;
  engineName: string;
  wasmBytes: number;
  expectedWasmBytes: number;
  cachedOffline: boolean;
  downloadProgress: number; // 0..1
  depth: number;
  seldepth: number;
  nodes: number;
  nps: number;
  lines: EngineLine[];
  errorMessage?: string;
}

export interface MoveExplanation {
  depth: number;
  bestMoveSan: string;
  bestMoveUci: string;
  playedMoveSan: string;
  playedMoveUci: string;
  headline: string;
  motifs: TacticalMotif[];
  terminologyDetails: string[];
  threatsAndTargets: string[];
  whyAlternativeWeaker: string;
  whatWentWrong: string[];
  opponentRefutationUci: string[];
  opponentRefutationSan: string[];
  bestLineUci: string[];
  bestLineSan: string[];
  refutationSummary: string;
  bestLineSummary: string;
  startFenBefore: string;
  startFenAfter: string;
}

export interface MoveAnalysisSnapshot {
  depth: number;
  multiPv: number;
  bestMoveUci: string;
  bestMoveSan: string;
  bestEvalWhite: EngineEval;
  playedEvalWhite: EngineEval;
  classification: MoveClassification;
  accuracy: number;
  centipawnLoss: number;
  multiPvLines: EngineLine[];
  timestamp: number;
  fromCache?: boolean;
}

export interface MoveAnalysis {
  depth: number;
  provisional: boolean;
  bestMoveUci: string;
  bestMoveSan: string;
  bestEvalWhite: EngineEval;
  playedEvalWhite: EngineEval;
  evalBeforeWhite?: EngineEval;
  evalAfterWhite?: EngineEval;
  bestWdlMover: WdlTriple;
  playedWdlMover: WdlTriple;
  expectedBest: number;
  expectedPlayed: number;
  expectedLoss: number;
  accuracy: number;
  classification: MoveClassification;
  centipawnLoss: number;
  bestPvUci: string[];
  bestPvSan: string[];
  multiPvLines?: EngineLine[];
  multiPvRequested?: number;
  fromCache?: boolean;
  explanation?: MoveExplanation;
}

export interface MoveNode {
  id: string;
  ply: number;
  san: string;
  uci: string;
  fenBefore: string;
  fenAfter: string;
  turn: Side;
  moveNumber: number;
  comments: string[];
  nags: number[];
  children: MoveNode[];
  parentId: string | null;
  analysis?: MoveAnalysis;
  analysisHistory?: MoveAnalysisSnapshot[];
}

export interface CachedPositionAnalysis {
  cacheKey: string;
  fenKey: string;
  searchMoveUci: string;
  depth: number;
  multiPv: number;
  bestmove: string;
  lines: EngineLine[];
  updatedAt: number;
}

export type GamePhase = 'opening' | 'middlegame' | 'endgame';

export type PieceRole = 'pawn' | 'knight' | 'bishop' | 'rook' | 'queen' | 'king';

export interface PhaseSideMetrics {
  accuracy: number | null;
  moves: number;
  avgCpLoss: number;
}

export interface PiecePerformanceEntry {
  role: PieceRole;
  label: string;
  whiteMoves: number;
  whiteAccuracy: number | null;
  whiteMistakes: number;
  blackMoves: number;
  blackAccuracy: number | null;
  blackMistakes: number;
}

export interface KeyMoment {
  nodeId: string;
  ply: number;
  moveNumber: number;
  side: Side;
  san: string;
  bestMoveSan: string;
  classification: MoveClassification;
  accuracy: number;
  centipawnLoss: number;
  expectedSwingPct: number;
  evalBefore: EngineEval;
  evalAfter: EngineEval;
  reason: string;
}

export interface SideReportMetrics {
  accuracy: number | null;
  analyzedMoves: number;
  avgCpLoss: number;
  checks: number;
  captures: number;
  criticalErrors: number;
  tacticalFinds: number;
  estimatedRating: number | null;
  phases: Record<GamePhase, PhaseSideMetrics>;
}

export interface GameReportData {
  summary: GameAccuracySummary;
  white: SideReportMetrics;
  black: SideReportMetrics;
  piecePerformance: PiecePerformanceEntry[];
  keyMoments: KeyMoment[];
  biggestMistakes: KeyMoment[];
  bestMoments: KeyMoment[];
  phaseRanges: {
    openingEndPly: number;
    endgameStartPly: number | null;
  };
}

export interface GameAccuracySummary {
  overall: number;
  white: number;
  black: number;
  provisional: boolean;
  analyzedMoves: number;
  completedAtTargetDepth: number;
  totalMoves: number;
  targetDepth: number;
  counts: Record<Side, Record<MoveClassification, number>>;
}

export interface StoredGame {
  id: string;
  title: string;
  white: string;
  black: string;
  event: string;
  date: string;
  result: string;
  pgn: string;
  initialFen: string;
  rootChildren: MoveNode[];
  analysisTargetDepth: number;
  analysisCompletedPlies: number;
  totalMainlinePlies: number;
  accuracySummary?: GameAccuracySummary;
  updatedAt: number;
}

export interface PlayGameRecord {
  id: string;
  playerColor: Side;
  fen: string;
  initialFen: string;
  movesUci: string[];
  movesSan: string[];
  positionHistory: string[];
  strengthPreset: PlayStrengthPreset;
  status: 'active' | 'white_win' | 'black_win' | 'draw';
  reason: string;
  updatedAt: number;
}

export interface BookMoveCandidate {
  uci: string;
  san: string;
  whiteWins: number;
  draws: number;
  blackWins: number;
  totalGames: number;
  source: 'local' | 'lichess';
  openingLabel?: string;
}

export interface ExplorerLookupResult {
  source: 'local' | 'lichess';
  opening: OpeningInfo | null;
  candidates: BookMoveCandidate[];
  totalGames: number;
  offlineFallback: boolean;
  note?: string;
}

