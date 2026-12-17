import type { MoveNode } from '../types/chess.ts';
import { formatEvalShort } from '../engine/uciParser.ts';

export interface EvalGraphPoint {
  index: number;
  x: number;
  y: number;
  node: MoveNode;
  clampedCp: number;
  isMate: boolean;
  evalLabel: string;
}

function evalToGraphCp(node: MoveNode): { clampedCp: number; isMate: boolean } {
  if (!node.analysis) return { clampedCp: 0, isMate: false };
  const ev = node.analysis.playedEvalWhite;
  if (ev.type === 'mate') {
    return {
      clampedCp: ev.value > 0 ? 1500 : -1500,
      isMate: true,
    };
  }
  return {
    clampedCp: Math.max(-1500, Math.min(1500, ev.value)),
    isMate: false,
  };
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

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/**
 * Pure geometry builder exposed for testing mate handling, partial analysis gaps, and coordinates.
 */
export function buildEvaluationGraphPoints(
  mainline: MoveNode[],
  width = 360,
  height = 128
): EvalGraphPoint[] {
  const padX = 8;
  const padY = 12;
  const plotW = width - padX * 2;
  const plotH = height - padY * 2;
  const midY = padY + plotH / 2;
  const total = mainline.length;
  const points: EvalGraphPoint[] = [];

  for (let i = 0; i < total; i++) {
    const node = mainline[i];
    if (!node.analysis) continue;
    const x = total === 1 ? padX + plotW / 2 : padX + (i / (total - 1)) * plotW;
    const { clampedCp, isMate } = evalToGraphCp(node);
    // Logistic-like smooth sigmoid response matching Chesserly-style eval curves
    const ratio = isMate ? Math.sign(clampedCp) : Math.tanh(clampedCp / 420);
    const y = midY - ratio * (plotH / 2 - 2);
    points.push({
      index: i,
      x,
      y,
      node,
      clampedCp,
      isMate,
      evalLabel: formatEvalShort(node.analysis.playedEvalWhite),
    });
  }

  return points;
}

export function renderEvaluationGraph(
  container: HTMLElement,
  mainline: MoveNode[],
  activeNodeId: string | null,
  onSelectPly: (nodeId: string) => void
): void {
  const w = 360;
  const h = 128;
  const padX = 8;
  const padY = 12;
  const plotH = h - padY * 2;
  const midY = padY + plotH / 2;

  const points = buildEvaluationGraphPoints(mainline, w, h);
  if (points.length === 0) {
    container.innerHTML = `
      <div class="graph-empty">
        Run Full-Game Analysis to generate the interactive Stockfish 19 evaluation graph.
      </div>
    `;
    return;
  }

  // Split into contiguous analyzed runs so unanalyzed gaps aren't silently bridged with false zero data
  const segments: EvalGraphPoint[][] = [];
  let currentSeg: EvalGraphPoint[] = [];
  for (const pt of points) {
    if (currentSeg.length === 0 || pt.index === currentSeg[currentSeg.length - 1].index + 1) {
      currentSeg.push(pt);
    } else {
      segments.push(currentSeg);
      currentSeg = [pt];
    }
  }
  if (currentSeg.length > 0) segments.push(currentSeg);

  const segmentPaths = segments
    .map((seg) => {
      const firstX = seg[0].x.toFixed(1);
      const lastX = seg[seg.length - 1].x.toFixed(1);
      const linePath =
        seg.length === 1
          ? `M ${firstX},${seg[0].y.toFixed(1)}`
          : seg
              .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)},${p.y.toFixed(1)}`)
              .join(' ');
      const areaPath =
        seg.length > 1
          ? `<path d="M ${firstX},${midY} L ${seg
              .map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`)
              .join(' L ')} L ${lastX},${midY} Z" fill="url(#evalFill)" />`
          : '';
      return `
        ${areaPath}
        <path d="${linePath}" fill="none" stroke="#E2E8F0" stroke-width="1.8" stroke-linejoin="round" />
      `;
    })
    .join('');

  const activePoint = points.find((p) => p.node.id === activeNodeId) ?? points[points.length - 1];

  const markers = points
    .filter((p) => {
      const c = p.node.analysis?.classification;
      return (
        p.isMate ||
        c === 'blunder' ||
        c === 'mistake' ||
        c === 'missed_win' ||
        c === 'brilliant' ||
        c === 'great'
      );
    })
    .map((p) => {
      const color = p.isMate ? '#F472B6' : colorForClass(p.node.analysis?.classification);
      return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${
        p.isMate ? '3.8' : '3.3'
      }" fill="${color}" stroke="#0B0E14" stroke-width="1" />`;
    })
    .join('');

  const isPartial = points.length < mainline.length;
  const formatPointReadout = (pt: EvalGraphPoint) => {
    const a = pt.node.analysis!;
    const mvNum = `${pt.node.moveNumber}${pt.node.turn === 'white' ? '.' : '...'}`;
    return `${mvNum} ${escapeHtml(pt.node.san)} · ${escapeHtml(pt.evalLabel)} · ${escapeHtml(
      a.classification.replace('_', ' ')
    )} (d${a.depth})`;
  };

  container.innerHTML = `
    <div class="eval-graph-header">
      <span class="eval-graph-readout" id="eval-graph-readout">${
        activePoint ? formatPointReadout(activePoint) : ''
      }</span>
      ${
        isPartial
          ? `<span class="eval-graph-partial">${points.length}/${mainline.length} analyzed</span>`
          : ''
      }
    </div>
    <svg viewBox="0 0 ${w} ${h}" class="ashlok-svg-chart interactive" role="img" aria-label="Interactive Game Evaluation Graph">
      <defs>
        <linearGradient id="evalFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#F8FAFC" stop-opacity="0.38" />
          <stop offset="50%" stop-color="#F8FAFC" stop-opacity="0.06" />
          <stop offset="100%" stop-color="#0F172A" stop-opacity="0.55" />
        </linearGradient>
      </defs>
      <line x1="${padX}" y1="${midY}" x2="${w - padX}" y2="${midY}" stroke="#475569" stroke-dasharray="3 3" stroke-width="1" />
      ${segmentPaths}
      ${markers}
      <line id="eval-hover-line" x1="${activePoint.x.toFixed(1)}" y1="${padY}" x2="${activePoint.x.toFixed(
    1
  )}" y2="${h - padY}" stroke="#D4AF37" stroke-width="1.4" />
      <circle id="eval-hover-dot" cx="${activePoint.x.toFixed(1)}" cy="${activePoint.y.toFixed(
    1
  )}" r="4.4" fill="#D4AF37" stroke="#0B0E14" stroke-width="1.2" />
    </svg>
  `;

  const svg = container.querySelector<SVGSVGElement>('svg');
  const readoutEl = container.querySelector<HTMLElement>('#eval-graph-readout');
  const hoverLine = container.querySelector<SVGLineElement>('#eval-hover-line');
  const hoverDot = container.querySelector<SVGCircleElement>('#eval-hover-dot');

  const findNearest = (clientX: number): EvalGraphPoint | null => {
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return null;
    const relX = ((clientX - rect.left) / rect.width) * w;
    let nearest = points[0];
    let bestDist = Infinity;
    for (const p of points) {
      const dist = Math.abs(p.x - relX);
      if (dist < bestDist) {
        bestDist = dist;
        nearest = p;
      }
    }
    return nearest;
  };

  svg?.addEventListener('pointermove', (ev) => {
    const pt = findNearest(ev.clientX);
    if (!pt) return;
    if (readoutEl) readoutEl.innerHTML = formatPointReadout(pt);
    hoverLine?.setAttribute('x1', pt.x.toFixed(1));
    hoverLine?.setAttribute('x2', pt.x.toFixed(1));
    hoverDot?.setAttribute('cx', pt.x.toFixed(1));
    hoverDot?.setAttribute('cy', pt.y.toFixed(1));
  });

  svg?.addEventListener('click', (ev) => {
    const pt = findNearest(ev.clientX);
    if (pt) onSelectPly(pt.node.id);
  });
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
    <svg viewBox="0 0 ${w} ${h}" class="ashlok-svg-chart interactive" role="img" aria-label="Ashlok Accuracy Graph">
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
