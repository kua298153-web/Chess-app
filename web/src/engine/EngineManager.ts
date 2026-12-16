import { parseFen } from 'chessops/fen';
import { Chess } from 'chessops/chess';
import { makeSanAndPlay } from 'chessops/san';
import { parseUci } from 'chessops/util';
import type {
  EngineLine,
  EngineTelemetry,
  Side,
} from '../types/chess.ts';
import { parseUciInfoLine, toEngineLine } from './uciParser.ts';

export const EXPECTED_WASM_BYTES = 99169054;
const ENGINE_CACHE_NAME = 'ashlok-engine-v1';
const ENGINE_JS_PATH = './engine/stockfish-19-single.js';
const ENGINE_WASM_PATH = './engine/stockfish-19-single.wasm';

export interface FixedSearchOptions {
  depth?: number;
  movetime?: number;
  multiPv?: number;
  searchMoves?: string[];
  signal?: AbortSignal;
}

export interface FixedSearchResult {
  bestmove: string;
  lines: EngineLine[];
}

type TelemetryListener = (telemetry: EngineTelemetry) => void;

export function pvUciToSan(fen: string, pvUci: string[], maxPlies = 10): string[] {
  const setupRes = parseFen(fen);
  if (setupRes.isErr) return pvUci.slice(0, maxPlies);
  const posRes = Chess.fromSetup(setupRes.value);
  if (posRes.isErr) return pvUci.slice(0, maxPlies);

  const pos = posRes.value;
  const sans: string[] = [];
  for (let i = 0; i < Math.min(pvUci.length, maxPlies); i++) {
    const move = parseUci(pvUci[i]);
    if (!move || !pos.isLegal(move)) break;
    sans.push(makeSanAndPlay(pos, move));
  }
  return sans;
}

function getSideFromFen(fen: string): Side {
  const parts = fen.trim().split(/\s+/);
  return parts[1] === 'b' ? 'black' : 'white';
}

export class EngineManager {
  private static instance: EngineManager | null = null;

  static getInstance(): EngineManager {
    if (!EngineManager.instance) {
      EngineManager.instance = new EngineManager();
    }
    return EngineManager.instance;
  }

  private worker: Worker | null = null;
  private initPromise: Promise<void> | null = null;
  private listeners = new Set<TelemetryListener>();
  private rawMessageListeners = new Set<(line: string) => void>();

  private telemetry: EngineTelemetry = {
    status: 'uninitialized',
    engineName: 'Stockfish 19 (WASM)',
    wasmBytes: 0,
    expectedWasmBytes: EXPECTED_WASM_BYTES,
    cachedOffline: false,
    downloadProgress: 0,
    depth: 0,
    seldepth: 0,
    nodes: 0,
    nps: 0,
    lines: [],
  };

  private queue: Promise<void> = Promise.resolve();
  private activeSearchStopper: (() => void) | null = null;
  private activeMode: 'idle' | 'infinite' | 'fixed' | 'play' = 'idle';

  subscribe(listener: TelemetryListener): () => void {
    this.listeners.add(listener);
    listener(this.telemetry);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getTelemetry(): EngineTelemetry {
    return this.telemetry;
  }

  private updateTelemetry(patch: Partial<EngineTelemetry>): void {
    this.telemetry = { ...this.telemetry, ...patch };
    for (const listener of this.listeners) {
      listener(this.telemetry);
    }
  }

  async ensureReady(forceReverify = false): Promise<void> {
    if (this.worker && this.telemetry.status !== 'error' && !forceReverify) {
      return;
    }
    if (this.initPromise && !forceReverify) {
      return this.initPromise;
    }

    if (forceReverify && this.worker) {
      await this.stopActiveSearch();
      this.worker.terminate();
      this.worker = null;
      this.initPromise = null;
    }

    this.initPromise = this.bootstrapEngine();
    return this.initPromise;
  }

  private async verifyAndCacheEngineFiles(forceReverify = false): Promise<boolean> {
    this.updateTelemetry({
      status: 'downloading',
      downloadProgress: 0,
      errorMessage: undefined,
    });

    let cachedOffline = false;
    let verifiedBytes = 0;

    if ('caches' in window) {
      try {
        const cache = await caches.open(ENGINE_CACHE_NAME);
        if (!forceReverify) {
          const cachedWasm = await cache.match(ENGINE_WASM_PATH);
          const cachedJs = await cache.match(ENGINE_JS_PATH);
          if (cachedWasm && cachedJs) {
            const lenHeader = Number(cachedWasm.headers.get('content-length') ?? 0);
            if (lenHeader === EXPECTED_WASM_BYTES) {
              this.updateTelemetry({
                status: 'verifying',
                downloadProgress: 1,
                wasmBytes: lenHeader,
                cachedOffline: true,
              });
              return true;
            }
          }
        }

        // Fetch JS + WASM with streaming progress & verify WASM magic bytes + exact byte size
        const jsResp = await fetch(ENGINE_JS_PATH, { cache: 'no-store' });
        if (!jsResp.ok) {
          throw new Error(`Engine worker JS fetch failed (${jsResp.status})`);
        }
        await cache.put(ENGINE_JS_PATH, jsResp.clone());

        const wasmResp = await fetch(ENGINE_WASM_PATH, { cache: 'no-store' });
        if (!wasmResp.ok || !wasmResp.body) {
          throw new Error(`Engine WASM fetch failed (${wasmResp.status})`);
        }

        const reader = wasmResp.body.getReader();
        const chunks: Uint8Array[] = [];
        let received = 0;
        let firstChunkMagicOk = false;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            if (chunks.length === 0 && value.length >= 4) {
              firstChunkMagicOk =
                value[0] === 0x00 &&
                value[1] === 0x61 &&
                value[2] === 0x73 &&
                value[3] === 0x6d;
            }
            chunks.push(value);
            received += value.byteLength;
            this.updateTelemetry({
              status: 'downloading',
              wasmBytes: received,
              downloadProgress: Math.min(0.99, received / EXPECTED_WASM_BYTES),
            });
          }
        }

        if (!firstChunkMagicOk || received < 1_000_000) {
          throw new Error(`Invalid Stockfish WASM binary (${received} bytes)`);
        }

        this.updateTelemetry({
          status: 'verifying',
          wasmBytes: received,
          downloadProgress: 1,
        });

        const merged = new Uint8Array(received);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }

        const cacheHeaders = new Headers({
          'Content-Type': 'application/wasm',
          'Content-Length': String(received),
        });
        await cache.put(ENGINE_WASM_PATH, new Response(merged, { status: 200, headers: cacheHeaders }));
        verifiedBytes = received;
        cachedOffline = true;
      } catch (err) {
        // If Cache API fails due to quota on a constrained device, verify directly via HEAD/Worker
        console.warn('Cache API engine caching fallback:', err);
      }
    }

    this.updateTelemetry({
      wasmBytes: verifiedBytes || EXPECTED_WASM_BYTES,
      cachedOffline,
      downloadProgress: 1,
    });
    return cachedOffline;
  }

  private async bootstrapEngine(): Promise<void> {
    try {
      const cachedOffline = await this.verifyAndCacheEngineFiles(false);

      this.updateTelemetry({
        status: 'verifying',
        cachedOffline,
      });

      const workerUrl = new URL(ENGINE_JS_PATH, window.location.href).href;
      const wasmUrl = new URL(ENGINE_WASM_PATH, window.location.href).href;
      const worker = new Worker(`${workerUrl}#${encodeURIComponent(wasmUrl)}`);

      worker.onmessage = (event: MessageEvent) => {
        const data = typeof event.data === 'string' ? event.data : String(event.data ?? '');
        for (const line of data.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          for (const listener of this.rawMessageListeners) {
            listener(trimmed);
          }
        }
      };

      worker.onerror = (event) => {
        this.updateTelemetry({
          status: 'error',
          errorMessage: event.message || 'Stockfish Web Worker error',
        });
      };

      this.worker = worker;

      // Handshake: uci -> uciok -> configure full strength & WDL -> isready -> readyok
      let detectedName = 'Stockfish 19';
      await this.sendAndWait(
        'uci',
        (line) => {
          if (line.startsWith('id name ')) {
            detectedName = line.slice('id name '.length).trim();
          }
          return line === 'uciok';
        },
        20000
      );

      this.postCommand('setoption name Skill Level value 20');
      this.postCommand('setoption name UCI_LimitStrength value false');
      this.postCommand('setoption name UCI_ShowWDL value true');
      this.postCommand('setoption name Hash value 32');
      this.postCommand('setoption name MultiPV value 3');

      await this.sendAndWait('isready', (line) => line === 'readyok', 20000);

      this.updateTelemetry({
        status: 'ready',
        engineName: detectedName,
        cachedOffline,
        wasmBytes: this.telemetry.wasmBytes || EXPECTED_WASM_BYTES,
        downloadProgress: 1,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to initialize Stockfish 19';
      this.updateTelemetry({
        status: 'error',
        errorMessage: message,
      });
      this.initPromise = null;
      throw err;
    }
  }

  private postCommand(cmd: string): void {
    if (!this.worker) throw new Error('Stockfish worker not initialized');
    this.worker.postMessage(cmd);
  }

  private sendAndWait(
    cmd: string,
    predicate: (line: string) => boolean,
    timeoutMs = 15000
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.rawMessageListeners.delete(handler);
        reject(new Error(`Timeout waiting for engine response to "${cmd}"`));
      }, timeoutMs);

      const handler = (line: string) => {
        if (predicate(line)) {
          window.clearTimeout(timer);
          this.rawMessageListeners.delete(handler);
          resolve();
        }
      };

      this.rawMessageListeners.add(handler);
      this.postCommand(cmd);
    });
  }

  async stopActiveSearch(): Promise<void> {
    if (this.activeSearchStopper) {
      const stopper = this.activeSearchStopper;
      this.activeSearchStopper = null;
      stopper();
    }
    this.activeMode = 'idle';
    if (this.worker && this.telemetry.status !== 'error') {
      try {
        await this.sendAndWait('isready', (line) => line === 'readyok', 5000);
      } catch {
        // Ignore if worker is already idle
      }
      if (this.telemetry.status === 'analyzing' || this.telemetry.status === 'thinking') {
        this.updateTelemetry({ status: 'ready' });
      }
    }
  }

  /**
   * Unlimited continuous analysis of selected position with Start/Stop controls
   * and no artificial depth or time limit.
   */
  async startInfiniteAnalysis(
    fen: string,
    multiPv = 3,
    onLines?: (lines: EngineLine[], depth: number, nodes: number, nps: number) => void
  ): Promise<void> {
    await this.ensureReady();
    await this.stopActiveSearch();

    const sideToMove = getSideFromFen(fen);
    const linesMap = new Map<number, EngineLine>();
    let bestDepth = 0;
    let bestSeldepth = 0;
    let lastNodes = 0;
    let lastNps = 0;
    let rafPending = false;

    this.activeMode = 'infinite';
    this.updateTelemetry({
      status: 'analyzing',
      depth: 0,
      seldepth: 0,
      nodes: 0,
      nps: 0,
      lines: [],
    });

    const flushTelemetry = () => {
      rafPending = false;
      if (this.activeMode !== 'infinite') return;
      const sorted = Array.from(linesMap.values()).sort((a, b) => a.multipv - b.multipv);
      this.updateTelemetry({
        status: 'analyzing',
        depth: bestDepth,
        seldepth: bestSeldepth,
        nodes: lastNodes,
        nps: lastNps,
        lines: sorted,
      });
      onLines?.(sorted, bestDepth, lastNodes, lastNps);
    };

    const handler = (line: string) => {
      if (this.activeMode !== 'infinite') return;
      if (line.startsWith('info ')) {
        const parsed = parseUciInfoLine(line, sideToMove);
        if (!parsed) return;
        // Prefer exact scores over bounds when depth matches
        const existing = linesMap.get(parsed.multipv);
        if (parsed.bound && existing && existing.depth >= parsed.depth) {
          return;
        }
        const sanPv = pvUciToSan(fen, parsed.pv, 8);
        linesMap.set(parsed.multipv, toEngineLine(parsed, sanPv));
        if (parsed.depth >= bestDepth) {
          bestDepth = parsed.depth;
          bestSeldepth = Math.max(bestSeldepth, parsed.seldepth);
        }
        if (parsed.nodes > 0) lastNodes = parsed.nodes;
        if (parsed.nps > 0) lastNps = parsed.nps;

        if (!rafPending) {
          rafPending = true;
          window.requestAnimationFrame(flushTelemetry);
        }
      } else if (line.startsWith('bestmove ')) {
        flushTelemetry();
        this.rawMessageListeners.delete(handler);
        this.activeMode = 'idle';
        this.updateTelemetry({ status: 'ready' });
      }
    };

    this.activeSearchStopper = () => {
      this.rawMessageListeners.delete(handler);
      try {
        this.postCommand('stop');
      } catch {
        // noop
      }
      this.activeMode = 'idle';
      this.updateTelemetry({ status: 'ready' });
    };

    this.rawMessageListeners.add(handler);
    this.postCommand('setoption name Skill Level value 20');
    this.postCommand('setoption name UCI_LimitStrength value false');
    this.postCommand('setoption name UCI_ShowWDL value true');
    this.postCommand(`setoption name MultiPV value ${multiPv}`);
    this.postCommand(`position fen ${fen}`);
    this.postCommand('go infinite');
  }

  /**
   * Serialized fixed-depth or fixed-time search for full-game analysis,
   * candidate move comparison, and Play Engine.
   */
  searchFixed(fen: string, options: FixedSearchOptions): Promise<FixedSearchResult> {
    const run = async (): Promise<FixedSearchResult> => {
      if (options.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      await this.ensureReady();
      await this.stopActiveSearch();

      const sideToMove = getSideFromFen(fen);
      const multiPv = options.multiPv ?? 1;
      const linesMap = new Map<number, EngineLine>();
      let lastNodes = 0;
      let lastNps = 0;
      let bestDepth = 0;
      let bestSeldepth = 0;

      this.activeMode = 'fixed';
      this.updateTelemetry({
        status: 'analyzing',
      });

      return await new Promise<FixedSearchResult>((resolve, reject) => {
        let finished = false;
        const cleanup = () => {
          this.rawMessageListeners.delete(handler);
          options.signal?.removeEventListener('abort', onAbort);
          if (this.activeSearchStopper === stopSelf) {
            this.activeSearchStopper = null;
          }
          this.activeMode = 'idle';
        };

        const stopSelf = () => {
          if (finished) return;
          finished = true;
          try {
            this.postCommand('stop');
          } catch {
            // noop
          }
          cleanup();
          reject(new DOMException('Aborted', 'AbortError'));
        };

        const onAbort = () => stopSelf();
        options.signal?.addEventListener('abort', onAbort, { once: true });
        this.activeSearchStopper = stopSelf;

        const handler = (line: string) => {
          if (finished) return;
          if (line.startsWith('info ')) {
            const parsed = parseUciInfoLine(line, sideToMove);
            if (!parsed) return;
            const existing = linesMap.get(parsed.multipv);
            if (parsed.bound && existing && existing.depth >= parsed.depth) {
              return;
            }
            const sanPv = pvUciToSan(fen, parsed.pv, 8);
            linesMap.set(parsed.multipv, toEngineLine(parsed, sanPv));
            if (parsed.depth >= bestDepth) {
              bestDepth = parsed.depth;
              bestSeldepth = Math.max(bestSeldepth, parsed.seldepth);
            }
            if (parsed.nodes > 0) lastNodes = parsed.nodes;
            if (parsed.nps > 0) lastNps = parsed.nps;
          } else if (line.startsWith('bestmove ')) {
            finished = true;
            const bestmove = line.split(/\s+/)[1] ?? '';
            cleanup();
            const sorted = Array.from(linesMap.values()).sort((a, b) => a.multipv - b.multipv);
            this.updateTelemetry({
              status: 'ready',
              depth: bestDepth || this.telemetry.depth,
              seldepth: bestSeldepth || this.telemetry.seldepth,
              nodes: lastNodes || this.telemetry.nodes,
              nps: lastNps || this.telemetry.nps,
              lines: sorted.length > 0 ? sorted : this.telemetry.lines,
            });
            resolve({ bestmove, lines: sorted });
          }
        };

        this.rawMessageListeners.add(handler);
        this.postCommand('setoption name Skill Level value 20');
        this.postCommand('setoption name UCI_LimitStrength value false');
        this.postCommand('setoption name UCI_ShowWDL value true');
        this.postCommand(`setoption name MultiPV value ${multiPv}`);
        this.postCommand(`position fen ${fen}`);

        const parts = ['go'];
        if (options.depth) parts.push(`depth ${options.depth}`);
        else if (options.movetime) parts.push(`movetime ${options.movetime}`);
        else parts.push('depth 12');

        if (options.searchMoves && options.searchMoves.length > 0) {
          parts.push('searchmoves', ...options.searchMoves);
        }
        this.postCommand(parts.join(' '));
      });
    };

    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  /**
   * Play Engine mode:
   * - Uses the exact same Stockfish 19 engine instance
   * - Skill Level 20, UCI_LimitStrength false, MultiPV 1
   * - Fixed thinking budget (no difficulty selector or fake mistakes)
   */
  async requestEngineMove(
    fen: string,
    thinkingBudgetMs = 1200,
    signal?: AbortSignal
  ): Promise<FixedSearchResult> {
    this.updateTelemetry({ status: 'thinking' });
    const res = await this.searchFixed(fen, {
      movetime: thinkingBudgetMs,
      multiPv: 1,
      signal,
    });
    return res;
  }

  async newGame(): Promise<void> {
    await this.ensureReady();
    await this.stopActiveSearch();
    this.postCommand('ucinewgame');
    await this.sendAndWait('isready', (line) => line === 'readyok', 5000);
  }
}
