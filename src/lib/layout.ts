/**
 * Layout reconstruction for offline OCR.
 *
 * Tesseract's default `data.text` drops most vertical structure: a page of
 * paragraphs, headings and list items can come back as one grey wall of lines.
 * This module rebuilds the structure from the geometry Tesseract already gives
 * us (block/paragraph/line/word bounding boxes) without any language model:
 *
 *   - paragraph breaks from block changes, vertical gaps, indentation, headings
 *   - line de-hyphenation ("informa-\ntion" -> "information")
 *   - wrapped-line merging so a paragraph does not gain a break per visual line
 *   - verbatim mode that keeps monospace alignment for tables and code
 */

import type { LayoutPreset, LineNode } from './types';

interface RawBbox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface RawWord {
  text?: string;
  confidence?: number;
  bbox?: RawBbox;
  font_size?: number;
  is_bold?: boolean;
}

interface RawLine {
  text?: string;
  confidence?: number;
  bbox?: RawBbox;
  words?: RawWord[];
}

interface RawParagraph {
  lines?: RawLine[];
  bbox?: RawBbox;
  confidence?: number;
}

interface RawBlock {
  paragraphs?: RawParagraph[];
  lines?: RawLine[];
  bbox?: RawBbox;
}

export interface TesseractDataLike {
  text?: string;
  confidence?: number;
  blocks?: RawBlock[] | null;
  paragraphs?: RawParagraph[] | null;
  lines?: RawLine[] | null;
  words?: RawWord[] | null;
}

export interface ReconstructOptions {
  preset: LayoutPreset;
  /** Text was produced with tessedit_preserve_interword_spaces=1. */
  preserveInterwordSpaces: boolean;
  /** Drop lines whose confidence is far below the page median. */
  dropLowConfidence: boolean;
}

export interface Reconstructed {
  text: string;
  meanConfidence: number;
  highConfidenceRatio: number;
  lineCount: number;
  paragraphCount: number;
}

const TERMINAL_PUNCT = /[.!?:;。！？；：]["'”’)\]]?\s*$/;
const HYPHEN_END = /[-‐‑–—]\s*$/;
const LIST_START = /^\s*(?:[-*•·▪◦‣o]|\(?\d{1,3}[.)]|[a-z][.)]|[ivxlcdm]{1,5}[.)])\s+/i;
const BULLET_ONLY = /^[-–—•·▪◦‣*_=~]{1,}$/;
const URL_OR_PATH = /(?:https?:\/\/|www\.|\\|\/)[^\s]+$/i;

function bboxOf(node: { bbox?: RawBbox }): RawBbox {
  const b = node.bbox;
  if (!b) return { x0: 0, y0: 0, x1: 0, y1: 0 };
  return b;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Collect every word from a Tesseract page in reading order. */
function collectWords(data: TesseractDataLike): RawWord[] {
  const out: RawWord[] = [];
  const blocks = data.blocks;
  if (blocks && blocks.length) {
    for (const block of blocks) {
      for (const par of block.paragraphs ?? []) {
        for (const line of par.lines ?? []) {
          for (const w of line.words ?? []) out.push(w);
        }
      }
    }
    if (out.length) return out;
  }
  for (const par of data.paragraphs ?? []) {
    for (const line of par.lines ?? []) {
      for (const w of line.words ?? []) out.push(w);
    }
  }
  if (out.length) return out;
  for (const line of data.lines ?? []) {
    for (const w of line.words ?? []) out.push(w);
  }
  if (out.length) return out;
  return data.words ?? [];
}

/**
 * Flatten the page into a reading-ordered list of line nodes.
 *
 * Falls back progressively: blocks -> paragraphs -> lines -> words. Tesseract
 * returns `blocks: null` for some page segmentation modes (notably when the
 * selection is a single line), so every level needs a fallback.
 */
export function extractLines(data: TesseractDataLike): LineNode[] {
  const nodes: LineNode[] = [];
  let blockIdx = 0;
  let parIdx = 0;

  const pushLine = (line: RawLine, bIdx: number, pIdx: number) => {
    const words = (line.words ?? []).filter((w) => (w.text ?? '').length > 0);
    const text = (line.text ?? words.map((w) => w.text ?? '').join(' ')).replace(/\s+$/, '');
    if (!text.trim()) return;
    const bbox = bboxOf(line);
    const fontSizes = words.map((w) => w.font_size ?? 0).filter((n) => n > 0);
    const wordHeights = words.map((w) => bboxOf(w).y1 - bboxOf(w).y0).filter((n) => n > 0);
    const boldWords = words.filter((w) => typeof w.is_bold === 'boolean');
    const boldish =
      boldWords.length >= Math.max(1, Math.ceil(words.length * 0.7)) &&
      boldWords.filter((w) => w.is_bold === true).length >= boldWords.length * 0.7;
    nodes.push({
      text,
      confidence: typeof line.confidence === 'number' ? line.confidence : 0,
      x0: bbox.x0,
      y0: bbox.y0,
      x1: bbox.x1,
      y1: bbox.y1,
      blockIdx: bIdx,
      parIdx: pIdx,
      fontSize: fontSizes.length ? median(fontSizes) : 0,
      boldish,
    });
  };

  const blocks = data.blocks;
  if (blocks && blocks.length) {
    blocks.forEach((block, bIdx) => {
      const paragraphs = block.paragraphs ?? [];
      if (paragraphs.length) {
        paragraphs.forEach((par, pIdx) => {
          for (const line of par.lines ?? []) pushLine(line, bIdx, pIdx);
        });
      } else {
        let pIdx = 0;
        for (const line of block.lines ?? []) {
          pushLine(line, bIdx, pIdx);
          pIdx += 1;
        }
      }
    });
    if (nodes.length) return nodes;
  }

  const paragraphs = data.paragraphs ?? [];
  if (paragraphs.length) {
    paragraphs.forEach((par, pIdx) => {
      for (const line of par.lines ?? []) pushLine(line, blockIdx, pIdx);
    });
    if (nodes.length) return nodes;
  }

  const lines = data.lines ?? [];
  if (lines.length) {
    lines.forEach((line, idx) => pushLine(line, blockIdx, idx));
    if (nodes.length) return nodes;
  }

  // Last resort: synthesise lines by clustering words on their y-centre.
  const words = collectWords(data);
  if (words.length) {
    const sorted = [...words].sort((a, b) => {
      const ba = bboxOf(a);
      const bb = bboxOf(b);
      return ba.y0 - bb.y0 || ba.x0 - bb.x0;
    });
    let current: RawWord[] = [];
    let currentY = Number.NaN;
    let currentHeight = 0;
    const flush = () => {
      if (!current.length) return;
      const text = current.map((w) => w.text ?? '').join(' ').trim();
      if (text) {
        const boxes = current.map(bboxOf);
        const confs = current.map((w) => w.confidence ?? 0);
        nodes.push({
          text,
          confidence: confs.reduce((a, b) => a + b, 0) / Math.max(1, confs.length),
          x0: Math.min(...boxes.map((b) => b.x0)),
          y0: Math.min(...boxes.map((b) => b.y0)),
          x1: Math.max(...boxes.map((b) => b.x1)),
          y1: Math.max(...boxes.map((b) => b.y1)),
          blockIdx: 0,
          parIdx: 0,
          fontSize: 0,
          boldish: false,
        });
      }
      current = [];
    };
    for (const word of sorted) {
      const b = bboxOf(word);
      const h = Math.max(1, b.y1 - b.y0);
      const cy = (b.y0 + b.y1) / 2;
      if (Number.isNaN(currentY)) {
        currentY = cy;
        currentHeight = h;
      } else if (Math.abs(cy - currentY) > currentHeight * 0.6) {
        flush();
        currentY = cy;
        currentHeight = h;
      }
      current.push(word);
    }
    flush();
  }

  return nodes;
}

/** Split the raw text into lines for the "verbatim" path. */
function verbatimText(data: TesseractDataLike, lines: LineNode[]): string {
  const raw = (data.text ?? '').replace(/\r\n?/g, '\n');
  if (!raw.trim()) return lines.map((l) => l.text).join('\n');
  return raw;
}

function looksLikeTable(lines: LineNode[], charWidth: number): boolean {
  if (lines.length < 3 || charWidth <= 0) return false;
  let alignedRuns = 0;
  for (let i = 1; i < lines.length; i += 1) {
    const gap = lines[i].x0 - lines[i - 1].x0;
    if (Math.abs(gap) > charWidth * 3) alignedRuns += 1;
  }
  return alignedRuns / lines.length > 0.5;
}

/**
 * Rebuild readable text with preserved paragraph structure.
 */
export function reconstructText(data: TesseractDataLike, options: ReconstructOptions): Reconstructed {
  const lines = extractLines(data);

  const pageConfidence =
    typeof data.confidence === 'number' && data.confidence > 0
      ? data.confidence
      : lines.length
        ? lines.reduce((a, l) => a + l.confidence, 0) / lines.length
        : 0;

  if (!lines.length) {
    const fallback = (data.text ?? '').trim();
    return {
      text: fallback,
      meanConfidence: pageConfidence,
      highConfidenceRatio: 0,
      lineCount: fallback ? fallback.split('\n').length : 0,
      paragraphCount: fallback ? 1 : 0,
    };
  }

  const heights = lines.map((l) => Math.max(1, l.y1 - l.y0)).filter((h) => h > 1);
  const medianHeight = median(heights) || 12;
  const charWidths = lines
    .map((l) => (l.x1 - l.x0) / Math.max(1, l.text.length))
    .filter((w) => w > 0.5 && w < medianHeight * 3);
  const charWidth = median(charWidths) || medianHeight * 0.5;
  const medianFontSize = median(lines.map((l) => l.fontSize).filter((f) => f > 0)) || 0;

  let accepted = lines;
  if (options.dropLowConfidence) {
    const cutoff = Math.max(25, Math.min(60, pageConfidence * 0.55));
    const kept = lines.filter((l) => l.confidence >= cutoff || !/[A-Za-z0-9]/.test(l.text));
    // Never drop everything - a low quality page should still be shown.
    if (kept.length >= Math.max(1, Math.floor(lines.length * 0.6))) accepted = kept;
  }

  const confidences = accepted.map((l) => l.confidence);
  const meanConfidence = confidences.reduce((a, b) => a + b, 0) / Math.max(1, confidences.length);
  const wordConfidences = collectWords(data).map((w) => w.confidence ?? 0).filter((c) => c > 0);
  const highConfidenceRatio = wordConfidences.length
    ? wordConfidences.filter((c) => c >= 80).length / wordConfidences.length
    : 0;

  if (options.preset === 'verbatim') {
    const raw = verbatimText(data, accepted);
    return {
      text: cleanup(raw, false),
      meanConfidence,
      highConfidenceRatio,
      lineCount: accepted.length,
      paragraphCount: countParagraphs(accepted, medianHeight),
    };
  }

  // ---- group lines into paragraphs -----------------------------------------
  interface Group {
    lines: LineNode[];
    left: number;
  }
  const groups: Group[] = [];
  let current: Group | null = null;
  const tableIsh = looksLikeTable(accepted, charWidth);

  accepted.forEach((line, idx) => {
    if (!current) {
      current = { lines: [line], left: line.x0 };
      groups.push(current);
      return;
    }
    const prev = current.lines[current.lines.length - 1];
    const gap = line.y0 - prev.y1;
    const samePar = line.blockIdx === prev.blockIdx && line.parIdx === prev.parIdx;
    const bigGap = gap > medianHeight * 0.7;
    const indent = line.x0 - current.left;
    const newIndent = indent > charWidth * 1.2 || indent < -charWidth * 1.2;
    const headingish =
      medianFontSize > 0 && line.fontSize > 0 && line.fontSize > medianFontSize * 1.15;
    const prevHeadingish =
      medianFontSize > 0 && prev.fontSize > 0 && prev.fontSize > medianFontSize * 1.15;
    const startsList = LIST_START.test(line.text);

    const newBlock = line.blockIdx !== prev.blockIdx;
    const breakHere =
      startsList ||
      headingish ||
      prevHeadingish ||
      (bigGap && newIndent) ||
      (!samePar && bigGap) ||
      (newBlock && bigGap) ||
      (!samePar && newIndent);
    const softBreak = !breakHere && newBlock && gap > medianHeight * 0.35;

    if (breakHere) {
      current = { lines: [line], left: line.x0 };
      groups.push(current);
    } else if (softBreak) {
      current = { lines: [line], left: line.x0 };
      groups.push(current);
    } else {
      current.lines.push(line);
      current.left = Math.min(current.left, line.x0);
    }
    void idx;
  });

  // ---- render groups -------------------------------------------------------
  const rendered: string[] = [];
  for (const group of groups) {
    if (group.lines.length === 1 && !LIST_START.test(group.lines[0].text)) {
      const only = group.lines[0].text;
      // Isolate decorative separators instead of gluing them to prose.
      if (BULLET_ONLY.test(only.trim())) {
        rendered.push('');
        continue;
      }
    }
    const outLines: string[] = [];
    for (let i = 0; i < group.lines.length; i += 1) {
      const line = group.lines[i];
      let text = line.text.trim();
      if (!text) continue;
      if (outLines.length) {
        const prev = outLines[outLines.length - 1];
        const shouldJoin =
          options.preset === 'compact' ||
          (HYPHEN_END.test(prev) &&
            !URL_OR_PATH.test(prev) &&
            /^[a-z]/.test(text) &&
            !LIST_START.test(text));
        if (shouldJoin) {
          if (HYPHEN_END.test(prev)) {
            outLines[outLines.length - 1] = prev.replace(HYPHEN_END, '') + text;
          } else {
            outLines[outLines.length - 1] = `${prev} ${text}`;
          }
          continue;
        }
      }
      // Keep deliberate indentation for list items and code blocks only.
      const indent = line.x0 - group.left;
      if (indent > charWidth * 2 && !tableIsh) {
        const spaces = Math.min(8, Math.round(indent / Math.max(1, charWidth)));
        text = ' '.repeat(spaces) + text;
      }
      outLines.push(text);
    }
    if (outLines.length) rendered.push(outLines.join('\n'));
  }

  const text = cleanup(
    rendered.filter((block) => block !== '').join('\n\n'),
    true,
  );

  return {
    text,
    meanConfidence,
    highConfidenceRatio,
    lineCount: accepted.length,
    paragraphCount: rendered.filter((b) => b.trim()).length,
  };
}

function countParagraphs(lines: LineNode[], medianHeight: number): number {
  let count = 1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].y0 - lines[i - 1].y1 > medianHeight * 0.7) count += 1;
  }
  return count;
}

/**
 * Align Tesseract's raw word confidences with the whitespace-separated words
 * of the reconstructed text, so the result card can highlight individual
 * low-confidence words. Returns one value per token of `text` (-1 = unknown).
 *
 * Reconstruction may join hyphenated words or drop weak lines, so the token
 * streams do not always match one-to-one; matching is sequential with a small
 * look-ahead window and unmatched output tokens stay unknown.
 */
export function alignWordConfidences(data: TesseractDataLike, text: string): number[] {
  const tokens = text.match(/\S+/g) ?? [];
  const out = new Array<number>(tokens.length).fill(-1);
  const raw = collectWords(data)
    .map((w) => ({
      text: (w.text ?? '').trim(),
      confidence: typeof w.confidence === 'number' ? w.confidence : 0,
    }))
    .filter((w) => w.text.length > 0);
  if (!raw.length) return out;
  const normalise = (value: string): string =>
    value.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  let cursor = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const target = normalise(tokens[i]);
    if (!target) continue;
    const limit = Math.min(raw.length, cursor + 60);
    for (let j = cursor; j < limit; j += 1) {
      if (normalise(raw[j].text) === target) {
        out[i] = raw[j].confidence;
        cursor = j + 1;
        break;
      }
    }
  }
  return out;
}

/** Normalise whitespace without destroying intentional indentation. */
export function cleanup(text: string, trimIndent: boolean): string {
  let out = text.replace(/\r\n?/g, '\n');
  if (trimIndent) {
    out = out
      .split('\n')
      .map((line) => line.replace(/[ \t]+$/, ''))
      .join('\n');
  } else {
    out = out
      .split('\n')
      .map((line) => line.replace(/\s+$/, ''))
      .join('\n');
  }
  out = out.replace(/\n{3,}/g, '\n\n');
  // Only collapse horizontal runs in the leading-indent-free balanced path;
  // verbatim output is passed through untouched so columns survive.
  if (trimIndent) {
    out = out.replace(/^[ \t]{1,3}$/gm, '');
  }
  return out.trim();
}
