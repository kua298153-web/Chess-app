import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(WEB_ROOT, '..');

const EXPECTED_STOCKFISH_VERSION = '19.0.2';
const EXPECTED_WASM_BYTES = 99169054;
const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d]);

const SRC_PKG_JSON = path.join(WEB_ROOT, 'node_modules/stockfish/package.json');
const SRC_JS = path.join(WEB_ROOT, 'node_modules/stockfish/bin/stockfish-19-single.js');
const SRC_WASM = path.join(WEB_ROOT, 'node_modules/stockfish/bin/stockfish-19-single.wasm');

const PUBLIC_ENGINE_DIR = path.join(WEB_ROOT, 'public/engine');
const PUBLIC_JS = path.join(PUBLIC_ENGINE_DIR, 'stockfish-19-single.js');
const PUBLIC_WASM = path.join(PUBLIC_ENGINE_DIR, 'stockfish-19-single.wasm');

const DIST_ENGINE_DIR = path.join(REPO_ROOT, 'app/src/main/assets/www/engine');
const DIST_JS = path.join(DIST_ENGINE_DIR, 'stockfish-19-single.js');
const DIST_WASM = path.join(DIST_ENGINE_DIR, 'stockfish-19-single.wasm');

function verifyWasmFile(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`[${label}] Missing Stockfish WASM binary: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (stat.size !== EXPECTED_WASM_BYTES) {
    throw new Error(
      `[${label}] Invalid WASM size at ${filePath}: expected ${EXPECTED_WASM_BYTES} bytes, got ${stat.size} bytes`
    );
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, header, 0, 4, 0);
    if (bytesRead !== 4 || !header.equals(WASM_MAGIC)) {
      throw new Error(
        `[${label}] Invalid WebAssembly magic bytes at ${filePath}: got ${header.toString('hex')}, expected 0061736d`
      );
    }
  } finally {
    fs.closeSync(fd);
  }
}

function verifyJsFile(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`[${label}] Missing Stockfish worker JS: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (stat.size < 1000) {
    throw new Error(`[${label}] Suspiciously small Stockfish worker JS at ${filePath}: ${stat.size} bytes`);
  }
}

function main() {
  const verifyDistOnly = process.argv.includes('--verify-dist');

  if (!verifyDistOnly) {
    if (!fs.existsSync(SRC_PKG_JSON)) {
      throw new Error(`stockfish package not installed at ${SRC_PKG_JSON}`);
    }
    const pkg = JSON.parse(fs.readFileSync(SRC_PKG_JSON, 'utf8'));
    if (pkg.version !== EXPECTED_STOCKFISH_VERSION) {
      throw new Error(
        `Pinned stockfish version mismatch: expected ${EXPECTED_STOCKFISH_VERSION}, found ${pkg.version}`
      );
    }

    verifyJsFile(SRC_JS, 'node_modules');
    verifyWasmFile(SRC_WASM, 'node_modules');

    fs.mkdirSync(PUBLIC_ENGINE_DIR, { recursive: true });
    fs.copyFileSync(SRC_JS, PUBLIC_JS);
    fs.copyFileSync(SRC_WASM, PUBLIC_WASM);

    verifyJsFile(PUBLIC_JS, 'web/public/engine');
    verifyWasmFile(PUBLIC_WASM, 'web/public/engine');
    console.log(
      `[prepare-engine] Verified & copied stockfish@${pkg.version} single-threaded WASM (${EXPECTED_WASM_BYTES} bytes, magic 0061736d) -> web/public/engine/`
    );
  } else {
    verifyJsFile(PUBLIC_JS, 'web/public/engine');
    verifyWasmFile(PUBLIC_WASM, 'web/public/engine');
    verifyJsFile(DIST_JS, 'app/src/main/assets/www/engine');
    verifyWasmFile(DIST_WASM, 'app/src/main/assets/www/engine');
    console.log(
      `[prepare-engine] Verified final Android assets in app/src/main/assets/www/engine/ (${EXPECTED_WASM_BYTES} bytes, magic 0061736d)`
    );
  }
}

main();
