/**
 * Page text geometry for selection snapping.
 *
 * Reads the visible text layout of the page through the DOM (Range client
 * rects), merges the fragments into text lines, groups lines into paragraph
 * blocks, and exposes the edges so the overlay can snap a dragged selection to
 * real text instead of cutting letters in half.
 *
 * Everything here works on plain numbers so it can be unit-tested without a
 * browser layout engine; only `collectTextGeometry` touches the DOM.
 */

export interface SnapBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface TextGeometry {
  lines: SnapBox[];
  blocks: SnapBox[];
}

export interface SnapCandidates {
  x: number[];
  y: number[];
}

/** Edge distance (CSS px) within which a selection edge jumps to a text edge. */
export const SNAP_TOLERANCE = 8;

const SKIP_PARENTS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'TEXTAREA',
  'TITLE',
  'OPTION',
  'OPTGROUP',
  'SELECT',
  'HEAD',
  'META',
  'LINK',
]);
const SKIPPED_INPUT_TYPES = new Set(['hidden', 'checkbox', 'radio', 'range', 'file', 'color']);
const MAX_TEXT_NODES = 12000;
const MAX_FRAGMENTS = 20000;
const MAX_CONTROLS = 600;

/**
 * Collect text lines and blocks currently visible in the viewport.
 * Never throws: returns empty geometry when the DOM is unavailable.
 */
export function collectTextGeometry(viewport: { width: number; height: number }): TextGeometry {
  const empty: TextGeometry = { lines: [], blocks: [] };
  if (typeof document === 'undefined' || !document.body) return empty;
  const vw = Math.max(1, viewport.width);
  const vh = Math.max(1, viewport.height);
  const inView = (r: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  }) => r.width >= 2 && r.height >= 2 && r.right > 0 && r.left < vw && r.bottom > 0 && r.top < vh;

  const fragments: SnapBox[] = [];
  try {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node: Node): number {
        const text = node.nodeValue;
        if (!text || !text.trim()) return NodeFilter.FILTER_REJECT;
        const parent = (node as Text).parentElement;
        if (!parent || SKIP_PARENTS.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const range = document.createRange();
    let nodes = 0;
    for (let node = walker.nextNode(); node && nodes < MAX_TEXT_NODES; node = walker.nextNode()) {
      nodes += 1;
      try {
        range.selectNodeContents(node);
        const rects = range.getClientRects();
        for (let i = 0; i < rects.length && fragments.length < MAX_FRAGMENTS; i += 1) {
          const r = rects[i];
          if (!inView(r)) continue;
          fragments.push({ x0: r.left, y0: r.top, x1: r.right, y1: r.bottom });
        }
      } catch {
        /* node was detached while walking */
      }
    }
    range.detach?.();
  } catch {
    return empty;
  }

  // Form controls render their value as a shadow value, not a text node, so
  // their box is the best available "line" for snapping.
  try {
    const controls = document.querySelectorAll<HTMLElement>('input, textarea, select');
    const limit = Math.min(controls.length, MAX_CONTROLS);
    for (let i = 0; i < limit; i += 1) {
      const control = controls[i];
      const type = (control as HTMLInputElement).type;
      if (control.tagName === 'INPUT' && SKIPPED_INPUT_TYPES.has(type)) continue;
      const r = control.getBoundingClientRect();
      if (!inView(r)) continue;
      fragments.push({ x0: r.left, y0: r.top, x1: r.right, y1: r.bottom });
    }
  } catch {
    /* ignore */
  }

  const lines = mergeFragmentsIntoLines(fragments);
  const blocks = groupLinesIntoBlocks(lines);
  return { lines, blocks };
}

interface WorkingLine extends SnapBox {
  cy: number;
  h: number;
}

/** Merge inline fragments (links, bold words, spans) that sit on the same visual line. */
export function mergeFragmentsIntoLines(fragments: SnapBox[]): SnapBox[] {
  if (!fragments.length) return [];
  const sorted = [...fragments].sort((a, b) => (a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2 || a.x0 - b.x0);
  const lines: WorkingLine[] = [];
  for (const f of sorted) {
    const cy = (f.y0 + f.y1) / 2;
    const h = Math.max(1, f.y1 - f.y0);
    let best: WorkingLine | null = null;
    let bestGap = Number.POSITIVE_INFINITY;
    // Fragments arrive sorted by vertical centre, so a matching line is always
    // among the most recently created ones.
    const from = Math.max(0, lines.length - 80);
    for (let i = lines.length - 1; i >= from; i -= 1) {
      const line = lines[i];
      if (Math.abs(line.cy - cy) > Math.min(line.h, h) * 0.45) continue;
      const gap = Math.max(f.x0 - line.x1, line.x0 - f.x1);
      const maxGap = Math.max(line.h, h) * 1.8 + 6;
      if (gap > maxGap) continue;
      if (gap < bestGap) {
        bestGap = gap;
        best = line;
      }
    }
    if (best) {
      const lineW = Math.max(1, best.x1 - best.x0);
      const newW = Math.max(1, f.x1 - f.x0);
      best.x0 = Math.min(best.x0, f.x0);
      best.x1 = Math.max(best.x1, f.x1);
      best.y0 = Math.min(best.y0, f.y0);
      best.y1 = Math.max(best.y1, f.y1);
      best.cy = (best.cy * lineW + cy * newW) / (lineW + newW);
      best.h = Math.max(best.h, h);
    } else {
      lines.push({ ...f, cy, h });
    }
  }
  return lines
    .map(({ x0, y0, x1, y1 }) => ({ x0, y0, x1, y1 }))
    .sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
}

interface WorkingBlock extends SnapBox {
  lineH: number;
  count: number;
}

/** Group stacked, horizontally overlapping lines of similar size into paragraph blocks. */
export function groupLinesIntoBlocks(lines: SnapBox[]): SnapBox[] {
  if (!lines.length) return [];
  const sorted = [...lines].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  const blocks: WorkingBlock[] = [];
  for (const line of sorted) {
    const h = Math.max(1, line.y1 - line.y0);
    let target: WorkingBlock | null = null;
    let bestScore = Number.POSITIVE_INFINITY;
    for (const block of blocks) {
      if (block.y1 > line.y0 + 2) continue; // blocks only grow downwards
      const gap = line.y0 - block.y1;
      const limit = Math.max(h, block.lineH) * 0.9 + 2;
      if (gap > limit) continue;
      const ratio = Math.max(h, block.lineH) / Math.max(1, Math.min(h, block.lineH));
      if (ratio > 1.9) continue; // headings do not belong to body text
      const overlap = Math.min(line.x1, block.x1) - Math.max(line.x0, block.x0);
      const minW = Math.max(1, Math.min(line.x1 - line.x0, block.x1 - block.x0));
      const aligned = Math.abs(line.x0 - block.x0) <= 10;
      if (overlap < Math.min(minW * 0.25, 24) && !aligned) continue; // separate columns
      const score = gap + Math.abs(line.x0 - block.x0) * 0.2;
      if (score < bestScore) {
        bestScore = score;
        target = block;
      }
    }
    if (target) {
      target.x0 = Math.min(target.x0, line.x0);
      target.x1 = Math.max(target.x1, line.x1);
      target.y0 = Math.min(target.y0, line.y0);
      target.y1 = Math.max(target.y1, line.y1);
      target.lineH = Math.max(target.lineH, h);
      target.count += 1;
    } else {
      blocks.push({ ...line, lineH: h, count: 1 });
    }
  }
  return blocks.map(({ x0, y0, x1, y1 }) => ({ x0, y0, x1, y1 }));
}

/** Flatten the chosen snap mode into sorted edge coordinates for fast lookups. */
export function buildSnapCandidates(geometry: TextGeometry, mode: 'off' | 'lines' | 'blocks'): SnapCandidates {
  if (mode === 'off') return { x: [], y: [] };
  const boxes = mode === 'blocks' ? geometry.blocks : geometry.lines;
  const xs: number[] = [];
  const ys: number[] = [];
  for (const box of boxes) {
    xs.push(box.x0, box.x1);
    ys.push(box.y0, box.y1);
  }
  xs.sort((a, b) => a - b);
  ys.sort((a, b) => a - b);
  return { x: xs, y: ys };
}

/** Closest edge coordinate within `tolerance`, or the original value. */
export function nearestEdge(
  value: number,
  edges: readonly number[],
  tolerance: number,
): { value: number; snapped: boolean } {
  let best = value;
  let bestDist = tolerance + 1e-6;
  let found = false;
  for (let i = 0; i < edges.length; i += 1) {
    const dist = Math.abs(edges[i] - value);
    if (dist < bestDist) {
      bestDist = dist;
      best = edges[i];
      found = true;
    }
  }
  return found ? { value: best, snapped: true } : { value, snapped: false };
}
