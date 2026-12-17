import type { MoveNode } from '../types/chess.ts';
import { evalToCentipawnsForMover } from '../engine/uciParser.ts';

function evalToNormalizedScore(node: MoveNode): number {
  if (!node.analysis) return 0;
  // Convert White eval to [-1000..+1000]
  const ev = node.analysis.playedEvalWhite;
  if (ev.type === 'mate') {
    return ev.value > 0 ? 1000 : -1000;
  }
  return Math.max(-1000, Math.min(1000, ev.value));
}

function colorForClass(cls?: string): string {
  switch (cls) {
    case 'brilliant':
      return '#22D3EE';
    case 'great':
      return '#60A5FA';
    case 'best':
      return '#22C55E';
    case 'excellent':
      return '#4ADE80';
    case 'good':
      return '#94A3B8';
    case 'inaccuracy':
      return '#FACC15';
    case 'mistake':
      return '#FB923C';
    case 'blunder':
    case 'missed_win':
      return '#EF4444';
    default:
      return '#64748B';
  }
}

export function renderEvaluationGraph(
  container: HTMLElement,
  mainline: MoveNode[],
  activeNodeId: string | null,
  onSelectPly: (nodeId: string) => void
): void {
  const analyzed = mainline.filter((n) => n.analysis);
  if (analyzed.length === 0) {
    container.innerHTML = `
      <div class="graph-empty">
        Run Full-Game Analysis to generate the Stockfish 19 evaluation curve.
      </div>
    `;
    return;
  }

  const w = 360;
  const h = 112;
  const padX = 8;
  const padY = 10;
  const plotW = w - padX * 2;
  const plotH = h - padY * 2;
  const midY = padY + plotH / 2;

  const total = mainline.length;
  const points: Array<{ x: number; y: number; node: MoveNode }> = [];

  for (let i = 0; i < mainline.length; i++) {
    const node = mainline[i];
    if (!node.analysis) continue;
    const x = total === 1 ? padX + plotW / 2 : padX + (i / (total - 1)) * plotW;
    const score = evalToNormalizedScore(node);
    const ratio = Math.tanh(score / 420); // -1..+1
    const y = midY - ratio * (plotH / 2 - 2);
    points.push({ x, y, node });
  }

  const polyPoints = points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const firstX = points[0].x.toFixed(1);
  const lastX = points[points.length - 1].x.toFixed(1);
  const areaPath = `M ${firstX},${midY} L ${points
    .map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`)
    .join(' L ')} L ${lastX},${midY} Z`;

  const activePoint = points.find((p) => p.node.id === activeNodeId);

  const circles = points
    .filter((p) => {
      const c = p.node.analysis?.classification;
      return (
        c === 'blunder' ||
        c === 'mistake' ||
        c === 'missed_win' ||
        c === 'brilliant' ||
        c === 'great'
      );
    })
    .map(
      (p) =>
        `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.4" fill="${colorForClass(
          p.node.analysis?.classification
        )}" stroke="#0B0E14" stroke-width="1" />`
    )
    .join('');

  container.innerHTML = `
    <svg viewBox="0 0 ${w} ${h}" class="ashlok-svg-chart" role="img" aria-label="Game Evaluation Graph">
      <defs>
        <linearGradient id="evalFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#F3F4F6" stop-opacity="0.35" />
          <stop offset="50%" stop-color="#F3F4F6" stop-opacity="0.06" />
          <stop offset="100%" stop-color="#1E293B" stop-opacity="0.45" />
        </linearGradient>
      </defs>
      <line x1="${padX}" y1="${midY}" x2="${w - padX}" y2="${midY}" stroke="#334155" stroke-dasharray="3 3" stroke-width="1" />
      <path d="${areaPath}" fill="url(#evalFill)" />
      <polyline points="${polyPoints}" fill="none" stroke="#E2E8F0" stroke-width="1.8" stroke-linejoin="round" />
      ${circles}
      ${
        activePoint
          ? `<line x1="${activePoint.x.toFixed(1)}" y1="${padY}" x2="${activePoint.x.toFixed(
              1
            )}" y2="${h - padY}" stroke="#D4AF37" stroke-width="1.4" />
             <circle cx="${activePoint.x.toFixed(1)}" cy="${activePoint.y.toFixed(
              1
            )}" r="4.2" fill="#D4AF37" stroke="#0B0E14" stroke-width="1.2" />`
          : ''
      }
    </svg>
  `;

  const svg = container.querySelector('svg');
  svg?.addEventListener('click', (ev) => {
    const rect = svg.getBoundingClientRect();
    const relX = ((ev.clientX - rect.left) / rect.width) * w;
    let nearest = points[0];
    let bestDist = Infinity;
    for (const p of points) {
      const dist = Math.abs(p.x - relX);
      if (dist < bestDist) {
        bestDist = dist;
        nearest = p;
      }
    }
    if (nearest) onSelectPly(nearest.node.id);
  });

  // Unused import guard
  void evalToCentipawnsForMover;
}

export function renderAccuracyGraph(
  container: HTMLElement,
  mainline: MoveNode[],
  activeNodeId: string | null,
  onSelectPly: (nodeId: string) => void
): void {
  const analyzed = mainline.filter((n) => n.analysis);
  if (analyzed.length === 0) {
    container.innerHTML = `
      <div class="graph-empty">
        Run Full-Game Analysis to plot Ashlok Accuracy (0–100%) per move.
      </div>
    `;
    return;
  }

  const w = 360;
  const h = 112;
  const padX = 8;
  const padY = 12;
  const plotW = w - padX * 2;
  const plotH = h - padY * 2;
  const total = mainline.length;
  const barW = Math.max(2, Math.min(8, plotW / Math.max(total, 1) - 1));

  const points: Array<{ x: number; y: number; node: MoveNode }> = [];
  const bars: string[] = [];

  for (let i = 0; i < mainline.length; i++) {
    const node = mainline[i];
    if (!node.analysis) continue;
    const x = total === 1 ? padX + plotW / 2 : padX + (i / (total - 1)) * plotW;
    const acc = node.analysis.accuracy;
    const y = padY + (1 - acc / 100) * plotH;
    const barH = Math.max(2, (acc / 100) * plotH);
    const isActive = node.id === activeNodeId;
    const fill = colorForClass(node.analysis.classification);

    bars.push(
      `<rect x="${(x - barW / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(
        1
      )}" height="${barH.toFixed(1)}" rx="1.2" fill="${fill}" opacity="${
        isActive ? '1' : node.turn === 'white' ? '0.88' : '0.68'
      }" ${isActive ? 'stroke="#D4AF37" stroke-width="1.2"' : ''} />`
    );
    points.push({ x, y, node });
  }

  const guide80 = padY + 0.2 * plotH;
  const guide50 = padY + 0.5 * plotH;

  container.innerHTML = `
    <svg viewBox="0 0 ${w} ${h}" class="ashlok-svg-chart" role="img" aria-label="Ashlok Accuracy Graph">
      <line x1="${padX}" y1="${guide80}" x2="${w - padX}" y2="${guide80}" stroke="#1E293B" stroke-dasharray="2 3" stroke-width="1" />
      <line x1="${padX}" y1="${guide50}" x2="${w - padX}" y2="${guide50}" stroke="#1E293B" stroke-dasharray="2 3" stroke-width="1" />
      ${bars.join('')}
    </svg>
  `;

  const svg = container.querySelector('svg');
  svg?.addEventListener('click', (ev) => {
    const rect = svg.getBoundingClientRect();
    const relX = ((ev.clientX - rect.left) / rect.width) * w;
    let nearest = points[0];
    let bestDist = Infinity;
    for (const p of points) {
      const dist = Math.abs(p.x - relX);
      if (dist < bestDist) {
        bestDist = dist;
        nearest = p;
      }
    }
    if (nearest) onSelectPly(nearest.node.id);
  });
}
