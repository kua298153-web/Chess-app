import { Chess } from 'chessops/chess';
import { makeFen, parseFen } from 'chessops/fen';
import { makeSanAndPlay } from 'chessops/san';
import { parseUci } from 'chessops/util';
import { lookupLocalExplorer, lookupOpeningExplorer } from '../analysis/explorer.ts';
import type { ExplorerLookupResult, MoveNode } from '../types/chess.ts';

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function formatGamesCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export interface ExplorerViewState {
  useOnline: boolean;
  db: 'masters' | 'lichess';
}

export function renderExplorerTabView(params: {
  container: HTMLElement;
  initialFen: string;
  currentFen: string;
  pathNodes: MoveNode[];
  state: ExplorerViewState;
  onToggleState: (next: ExplorerViewState) => void;
  onPlayBookMove: (ev: {
    uci: string;
    san: string;
    fenBefore: string;
    fenAfter: string;
  }) => void;
}): void {
  const { container, initialFen, currentFen, pathNodes, state, onToggleState, onPlayBookMove } =
    params;

  const paintResult = (res: ExplorerLookupResult, loading = false) => {
    const openingHtml = res.opening
      ? `<div class="explorer-opening-pill">
           <span class="eco-code">${escapeHtml(res.opening.eco)}</span>
           <strong>${escapeHtml(res.opening.name)}</strong>
           ${res.opening.variation ? `<span>· ${escapeHtml(res.opening.variation)}</span>` : ''}
         </div>`
      : `<div class="explorer-opening-pill muted">No named ECO book match at current position</div>`;

    const candidatesHtml =
      res.candidates.length > 0
        ? res.candidates
            .map((c) => {
              const tot = Math.max(1, c.totalGames);
              const wPct = Math.round((c.whiteWins / tot) * 100);
              const dPct = Math.round((c.draws / tot) * 100);
              const bPct = Math.max(0, 100 - wPct - dPct);
              const isOnlineStats = c.source === 'lichess';
              return `
                <button type="button" class="explorer-move-row" data-book-uci="${escapeHtml(c.uci)}">
                  <div class="explorer-move-left">
                    <span class="explorer-san">${escapeHtml(c.san)}</span>
                    ${
                      c.openingLabel
                        ? `<span class="explorer-sub-label">${escapeHtml(c.openingLabel)}</span>`
                        : `<span class="explorer-sub-label">${formatGamesCount(c.totalGames)} games</span>`
                    }
                  </div>
                  ${
                    isOnlineStats
                      ? `<div class="explorer-wdl-bar" title="White ${wPct}% / Draw ${dPct}% / Black ${bPct}%">
                           <span class="wdl-w" style="width:${wPct}%">${wPct > 18 ? `${wPct}%` : ''}</span>
                           <span class="wdl-d" style="width:${dPct}%"></span>
                           <span class="wdl-b" style="width:${bPct}%">${bPct > 18 ? `${bPct}%` : ''}</span>
                         </div>`
                      : `<span class="explorer-book-badge">ECO Book · ${c.totalGames} line${
                          c.totalGames > 1 ? 's' : ''
                        }</span>`
                  }
                </button>
              `;
            })
            .join('')
        : `<div class="empty-hint">Out of opening book here. Use Infinite or Full-Game Analysis to inspect Stockfish 19 lines.</div>`;

    container.innerHTML = `
      <div class="explorer-card">
        <div class="explorer-toolbar">
          <div class="explorer-mode-group">
            <button type="button" class="pill-btn ${!state.useOnline ? 'gold' : 'ghost'}" id="exp-mode-local">
              Offline ECO Book
            </button>
            <button type="button" class="pill-btn ${state.useOnline && state.db === 'masters' ? 'gold' : 'ghost'}" id="exp-mode-masters">
              Masters (Online)
            </button>
            <button type="button" class="pill-btn ${state.useOnline && state.db === 'lichess' ? 'gold' : 'ghost'}" id="exp-mode-lichess">
              Lichess (Online)
            </button>
          </div>
          <span class="explorer-note">${loading ? 'Querying explorer…' : escapeHtml(res.note ?? '')}</span>
        </div>

        ${openingHtml}

        <div class="section-label" style="margin-top: 8px;">Candidate Book Moves (Tap to play)</div>
        <div class="explorer-moves-list">
          ${candidatesHtml}
        </div>
      </div>
    `;

    container.querySelector('#exp-mode-local')?.addEventListener('click', () => {
      onToggleState({ useOnline: false, db: state.db });
    });
    container.querySelector('#exp-mode-masters')?.addEventListener('click', () => {
      onToggleState({ useOnline: true, db: 'masters' });
    });
    container.querySelector('#exp-mode-lichess')?.addEventListener('click', () => {
      onToggleState({ useOnline: true, db: 'lichess' });
    });

    container.querySelectorAll<HTMLButtonElement>('[data-book-uci]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const uci = btn.dataset.bookUci;
        if (!uci) return;
        const setup = parseFen(currentFen);
        if (setup.isErr) return;
        const pos = Chess.fromSetup(setup.value);
        if (pos.isErr) return;
        const m = parseUci(uci);
        if (!m || !pos.value.isLegal(m)) return;
        const san = makeSanAndPlay(pos.value, m);
        const fenAfter = makeFen(pos.value.toSetup());
        onPlayBookMove({ uci, san, fenBefore: currentFen, fenAfter });
      });
    });
  };

  // Render offline local ECO book immediately so there's zero lag
  const localInitial = lookupLocalExplorer({ initialFen, currentFen, pathNodes });
  paintResult(localInitial, state.useOnline);

  if (state.useOnline) {
    void lookupOpeningExplorer({
      initialFen,
      currentFen,
      pathNodes,
      useOnline: true,
      db: state.db,
    }).then((onlineRes) => {
      if (container.isConnected) {
        paintResult(onlineRes, false);
      }
    });
  }
}
