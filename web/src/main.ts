import '@lichess-org/chessground/assets/chessground.base.css';
import '@lichess-org/chessground/assets/chessground.brown.css';
import '@lichess-org/chessground/assets/chessground.cburnett.css';
import './styles/main.css';

import { EngineManager } from './engine/EngineManager.ts';
import type { EngineTelemetry } from './types/chess.ts';
import { AnalysisSection } from './ui/AnalysisSection.ts';
import { PlaySection } from './ui/PlaySection.ts';

type MainSection = 'analysis' | 'play';

function registerOfflineServiceWorker(): void {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch((err) => {
      console.warn('Service worker registration skipped:', err);
    });
  }
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function bootstrapApp(): void {
  registerOfflineServiceWorker();

  const appRoot = document.querySelector<HTMLElement>('#app')!;
  appRoot.innerHTML = `
    <div class="ashlok-shell">
      <header class="top-bar">
        <div class="brand">
          <span class="brand-mark" aria-hidden="true">♞</span>
          <div class="brand-text">
            <span class="brand-name">ASHLOK CHESS</span>
            <span class="brand-sub">Stockfish 19 · Offline Personal Suite</span>
          </div>
        </div>
        <button type="button" class="engine-status-pill" id="btn-engine-info" aria-label="Stockfish 19 offline engine status">
          <span class="status-dot" id="engine-status-dot"></span>
          <span id="engine-status-label">Initializing…</span>
        </button>
      </header>

      <main class="main-viewport">
        <section id="section-analysis" class="main-section active" aria-label="Game Analysis"></section>
        <section id="section-play" class="main-section hidden" aria-label="Play Engine"></section>
      </main>

      <nav class="bottom-nav" aria-label="Primary sections">
        <button type="button" class="nav-tab active" data-section="analysis">
          <span class="nav-label">GAME ANALYSIS</span>
        </button>
        <button type="button" class="nav-tab" data-section="play">
          <span class="nav-label">PLAY ENGINE</span>
        </button>
      </nav>

      <div class="modal-backdrop hidden" id="engine-modal">
        <div class="modal-card">
          <div class="modal-title">Stockfish 19 Engine Manager</div>
          <div class="modal-body" id="engine-modal-body"></div>
          <div class="modal-actions">
            <button type="button" class="pill-btn accent" id="btn-reverify-engine">Re-Verify Offline Cache</button>
            <button type="button" class="pill-btn ghost" id="btn-close-modal">Close</button>
          </div>
        </div>
      </div>
    </div>
  `;

  const engine = EngineManager.getInstance();
  const analysisEl = appRoot.querySelector<HTMLElement>('#section-analysis')!;
  const playEl = appRoot.querySelector<HTMLElement>('#section-play')!;

  const analysisSection = new AnalysisSection(analysisEl, engine);
  const playSection = new PlaySection(playEl, engine, (storedGame) => {
    void switchSection('analysis').then(() => analysisSection.loadExternalGame(storedGame));
  });

  let currentSection: MainSection = 'analysis';
  const navTabs = appRoot.querySelectorAll<HTMLButtonElement>('.nav-tab');

  async function switchSection(next: MainSection): Promise<void> {
    if (next === currentSection) return;
    if (currentSection === 'analysis') {
      await analysisSection.onSectionDeactivated();
    } else {
      await playSection.onSectionDeactivated();
    }

    currentSection = next;
    analysisEl.classList.toggle('hidden', next !== 'analysis');
    analysisEl.classList.toggle('active', next === 'analysis');
    playEl.classList.toggle('hidden', next !== 'play');
    playEl.classList.toggle('active', next === 'play');
    navTabs.forEach((tab) => tab.classList.toggle('active', tab.dataset.section === next));

    if (next === 'analysis') {
      analysisSection.onSectionActivated();
    } else {
      playSection.onSectionActivated();
    }
  }

  navTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const target = tab.dataset.section as MainSection;
      void switchSection(target);
    });
  });

  // Expose clean back handler for Android MainActivity
  (window as unknown as { __ashlokHandleBack?: () => boolean }).__ashlokHandleBack = () => {
    const modal = appRoot.querySelector('#engine-modal')!;
    if (!modal.classList.contains('hidden')) {
      modal.classList.add('hidden');
      return true;
    }
    if (currentSection === 'play') {
      void switchSection('analysis');
      return true;
    }
    return false;
  };

  const statusDot = appRoot.querySelector<HTMLElement>('#engine-status-dot')!;
  const statusLabel = appRoot.querySelector<HTMLElement>('#engine-status-label')!;
  const modalEl = appRoot.querySelector<HTMLElement>('#engine-modal')!;
  const modalBodyEl = appRoot.querySelector<HTMLElement>('#engine-modal-body')!;

  let latestTelemetry: EngineTelemetry = engine.getTelemetry();

  const renderEngineModal = (t: EngineTelemetry) => {
    modalBodyEl.innerHTML = `
      <div class="modal-kv"><span>Engine</span><strong>${t.engineName}</strong></div>
      <div class="modal-kv"><span>Build</span><strong>stockfish-19-single.wasm (GPL-3.0)</strong></div>
      <div class="modal-kv"><span>Binary Size</span><strong>${formatMb(t.wasmBytes || t.expectedWasmBytes)}</strong></div>
      <div class="modal-kv"><span>Offline Cache</span><strong>${t.cachedOffline ? 'Verified in Cache API' : 'Direct Asset Stream'}</strong></div>
      <div class="modal-kv"><span>Strength Policy</span><strong>Skill Level 20 · LimitStrength Off</strong></div>
      <div class="modal-kv"><span>Status</span><strong>${t.status.toUpperCase()}</strong></div>
      ${t.errorMessage ? `<div class="notice-bar">${t.errorMessage}</div>` : ''}
    `;
  };

  engine.subscribe((t) => {
    latestTelemetry = t;
    statusDot.className = `status-dot ${t.status}`;
    if (t.status === 'downloading') {
      statusLabel.textContent = `Loading ${Math.round(t.downloadProgress * 100)}%`;
    } else if (t.status === 'verifying') {
      statusLabel.textContent = 'Verifying…';
    } else if (t.status === 'analyzing') {
      statusLabel.textContent = `Analyzing d${t.depth}`;
    } else if (t.status === 'thinking') {
      statusLabel.textContent = 'Thinking…';
    } else if (t.status === 'error') {
      statusLabel.textContent = 'Engine Error';
    } else {
      statusLabel.textContent = t.cachedOffline ? 'SF19 Offline' : 'SF19 Ready';
    }
    if (!modalEl.classList.contains('hidden')) {
      renderEngineModal(t);
    }
  });

  appRoot.querySelector('#btn-engine-info')?.addEventListener('click', () => {
    renderEngineModal(latestTelemetry);
    modalEl.classList.remove('hidden');
  });

  appRoot.querySelector('#btn-close-modal')?.addEventListener('click', () => {
    modalEl.classList.add('hidden');
  });

  appRoot.querySelector('#btn-reverify-engine')?.addEventListener('click', () => {
    void engine.ensureReady(true);
  });

  // Start initial engine download & verification immediately on launch
  void engine.ensureReady();
}

bootstrapApp();
