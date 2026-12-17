import { formatEvalShort } from '../engine/uciParser.ts';
import { classificationLabel } from '../analysis/accuracy.ts';
import { computeGameReport } from '../analysis/report.ts';
import type { MoveClassification, MoveNode, Side, StoredGame } from '../types/chess.ts';
import { renderAccuracyGraph, renderEvaluationGraph } from './GraphsView.ts';

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function fmtPhaseAcc(val: number | null): string {
  return val === null ? '—' : `${val.toFixed(1)}%`;
}

export function renderReportTabView(params: {
  container: HTMLElement;
  game: StoredGame;
  mainline: MoveNode[];
  activeNodeId: string | null;
  onJumpToNode: (nodeId: string) => void;
}): void {
  const { container, game, mainline, activeNodeId, onJumpToNode } = params;
  const targetDepth = game.analysisTargetDepth || 14;
  const report = computeGameReport(mainline, targetDepth);
  const summary = report.summary;
  const hasAnyAnalyzed = summary.analyzedMoves > 0;

  const classes: MoveClassification[] = [
    'brilliant',
    'great',
    'best',
    'excellent',
    'good',
    'inaccuracy',
    'mistake',
    'blunder',
    'missed_win',
  ];

  const renderMomentsList = (
    title: string,
    emptyText: string,
    moments: typeof report.keyMoments
  ): string => `
    <div class="report-card">
      <div class="section-label">${title}</div>
      ${
        moments.length === 0
          ? `<div class="empty-hint">${emptyText}</div>`
          : `<div class="moments-list">
              ${moments
                .map(
                  (m) => `
                <button type="button" class="moment-row" data-jump-node="${m.nodeId}">
                  <div class="moment-top">
                    <span class="cls-pill cls-${m.classification}">${classificationLabel(
                    m.classification
                  )}</span>
                    <strong>${m.moveNumber}${m.side === 'white' ? '.' : '...'} ${escapeHtml(
                    m.san
                  )}</strong>
                    <span class="moment-swing">Best ${escapeHtml(m.bestMoveSan)} · ${escapeHtml(
                    formatEvalShort(m.evalBefore)
                  )} → ${escapeHtml(formatEvalShort(m.evalAfter))}</span>
                  </div>
                  <div class="moment-reason">${escapeHtml(m.reason)}</div>
                </button>`
                )
                .join('')}
            </div>`
      }
    </div>
  `;

  container.innerHTML = `
    <div class="accuracy-card">
      <div class="acc-header-row">
        <div>
          <div class="section-label">CHESSERLY-STYLE GAME REPORT</div>
          <div class="acc-subtitle">
            Ashlok Accuracy via Stockfish 19 WDL ·
            ${
              !hasAnyAnalyzed
                ? 'Unanalyzed'
                : summary.provisional
                  ? `<span class="prov-tag">Provisional (${summary.analyzedMoves}/${summary.totalMoves} moves)</span>`
                  : `<span class="final-tag">Verified at Depth ${summary.targetDepth}</span>`
            }
          </div>
        </div>
      </div>

      <div class="acc-score-grid">
        <div class="acc-stat overall">
          <span class="acc-stat-label">Overall</span>
          <span class="acc-stat-val">${hasAnyAnalyzed ? `${summary.overall.toFixed(1)}%` : '—'}</span>
          <span class="acc-stat-sub">${summary.completedAtTargetDepth}/${summary.totalMoves} @ d${summary.targetDepth}</span>
        </div>
        <div class="acc-stat white">
          <span class="acc-stat-label">White</span>
          <span class="acc-stat-val">${report.white.accuracy !== null ? `${report.white.accuracy.toFixed(1)}%` : '—'}</span>
          <span class="acc-stat-sub">${
            report.white.estimatedRating !== null
              ? `Est. Perf ~${report.white.estimatedRating}*`
              : 'Unrated'
          }</span>
        </div>
        <div class="acc-stat black">
          <span class="acc-stat-label">Black</span>
          <span class="acc-stat-val">${report.black.accuracy !== null ? `${report.black.accuracy.toFixed(1)}%` : '—'}</span>
          <span class="acc-stat-sub">${
            report.black.estimatedRating !== null
              ? `Est. Perf ~${report.black.estimatedRating}*`
              : 'Unrated'
          }</span>
        </div>
      </div>

      ${
        hasAnyAnalyzed
          ? `<div class="perf-disclaimer">
               *Estimated Performance is an engine-derived heuristic from analyzed accuracy &amp; centipawn loss (avg ${report.white.avgCpLoss} / ${report.black.avgCpLoss} cp), not an official FIDE/Elo rating.
             </div>`
          : ''
      }

      ${
        hasAnyAnalyzed
          ? `<div class="cls-table">
              <div class="cls-table-row header">
                <span>Classification (Tap count to jump)</span><span>White</span><span>Black</span>
              </div>
              ${classes
                .map((c) => {
                  const wc = summary.counts.white[c];
                  const bc = summary.counts.black[c];
                  return `
                  <div class="cls-table-row">
                    <span><i class="dot cls-${c}"></i>${classificationLabel(c)}</span>
                    <button type="button" class="cls-count-btn" data-jump-cls="${c}" data-jump-side="white" ${
                      wc === 0 ? 'disabled' : ''
                    }>${wc}</button>
                    <button type="button" class="cls-count-btn" data-jump-cls="${c}" data-jump-side="black" ${
                      bc === 0 ? 'disabled' : ''
                    }>${bc}</button>
                  </div>`;
                })
                .join('')}
            </div>`
          : `<div class="empty-hint">Tap <strong>Analyze Game</strong> to compute full accuracy, phases, piece stats, and key moments.</div>`
      }
    </div>

    <div class="graph-card">
      <div class="section-label">Evaluation Graph (Hover/Tap to inspect · Click to jump)</div>
      <div id="eval-graph-host"></div>
    </div>

    ${
      hasAnyAnalyzed
        ? `
      <div class="report-card">
        <div class="section-label">Phase Performance (Opening · Middlegame · Endgame)</div>
        <div class="phase-grid">
          <div class="phase-row header"><span>Phase</span><span>White</span><span>Black</span></div>
          ${(['opening', 'middlegame', 'endgame'] as const)
            .map(
              (ph) => `
            <div class="phase-row">
              <span class="phase-name">${ph[0].toUpperCase() + ph.slice(1)}</span>
              <span>${fmtPhaseAcc(report.white.phases[ph].accuracy)} (${report.white.phases[ph].moves})</span>
              <span>${fmtPhaseAcc(report.black.phases[ph].accuracy)} (${report.black.phases[ph].moves})</span>
            </div>`
            )
            .join('')}
        </div>
      </div>

      <div class="report-card">
        <div class="section-label">Piece-Wise Accuracy &amp; Mistakes</div>
        <div class="phase-grid">
          <div class="phase-row header"><span>Piece</span><span>White (Acc / Err)</span><span>Black (Acc / Err)</span></div>
          ${report.piecePerformance
            .filter((p) => p.whiteMoves > 0 || p.blackMoves > 0)
            .map(
              (p) => `
            <div class="phase-row">
              <span class="phase-name">${p.label}</span>
              <span>${fmtPhaseAcc(p.whiteAccuracy)} · ${p.whiteMistakes} err (${p.whiteMoves})</span>
              <span>${fmtPhaseAcc(p.blackAccuracy)} · ${p.blackMistakes} err (${p.blackMoves})</span>
            </div>`
            )
            .join('')}
        </div>
      </div>

      ${renderMomentsList(
        'Key Moments &amp; Turning Points',
        'No major turning-point swings detected in analyzed moves.',
        report.keyMoments
      )}

      ${renderMomentsList(
        'Biggest Mistakes &amp; Missed Opportunities',
        'Clean play — no inaccuracies, mistakes, or blunders recorded.',
        report.biggestMistakes
      )}
    `
        : ''
    }

    <div class="graph-card">
      <div class="section-label">Ashlok Move Accuracy (0–100%)</div>
      <div id="accuracy-graph-host"></div>
    </div>
  `;

  const evalHost = container.querySelector<HTMLElement>('#eval-graph-host')!;
  const accHost = container.querySelector<HTMLElement>('#accuracy-graph-host')!;

  renderEvaluationGraph(evalHost, mainline, activeNodeId, onJumpToNode);
  renderAccuracyGraph(accHost, mainline, activeNodeId, onJumpToNode);

  container.querySelectorAll<HTMLButtonElement>('[data-jump-node]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.jumpNode;
      if (id) onJumpToNode(id);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-jump-cls]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cls = btn.dataset.jumpCls as MoveClassification;
      const side = btn.dataset.jumpSide as Side;
      const hit = mainline.find((n) => n.turn === side && n.analysis?.classification === cls);
      if (hit) onJumpToNode(hit.id);
    });
  });
}
