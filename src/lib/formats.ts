/**
 * Format detection and text conversions for the result card.
 *
 * Pure string helpers (no DOM / chrome APIs) used by:
 *   - "Copy as": plain text, Markdown, or one line with collapsed spaces
 *   - Export: .md (with code fences / Markdown tables), .csv (table rows)
 *   - the format pill shown in the result card
 */

export type DetectedKind = 'text' | 'code' | 'table';

export interface TableInfo {
  rows: string[][];
  columns: number;
  delimiter: 'pipe' | 'tab' | 'spaces' | 'comma';
}

export interface FormatDetection {
  kind: DetectedKind;
  /** Fence language for code, when it could be identified. */
  language?: string;
  table?: TableInfo;
}

// ---------------------------------------------------------------------------
// table detection
// ---------------------------------------------------------------------------

function nonEmpty(input: string): string[] {
  return input
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => line.trim().length > 0);
}

function modalValue(values: number[]): { value: number; hits: number } {
  const counts = new Map<number, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  let bestValue = 0;
  let bestHits = 0;
  for (const [value, hits] of counts) {
    if (hits > bestHits || (hits === bestHits && value > bestValue)) {
      bestValue = value;
      bestHits = hits;
    }
  }
  return { value: bestValue, hits: bestHits };
}

function consistentTable(
  candidates: string[][],
  delimiter: TableInfo['delimiter'],
  minRows: number,
  minShare = 0.6,
): TableInfo | null {
  if (candidates.length < minRows) return null;
  const widths = candidates.map((cells) => cells.length);
  const modal = modalValue(widths);
  if (modal.value < 2) return null;
  const rows = candidates
    .filter((cells) => cells.length === modal.value)
    .map((cells) => cells.map((cell) => cell.trim()));
  if (rows.length < minRows || rows.length / candidates.length < minShare) return null;
  return { rows, columns: modal.value, delimiter };
}

/** Simple RFC-4180-ish single line splitter (quotes may contain commas / doubled quotes). */
export function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"' && current === '') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells;
}

function detectTable(text: string): TableInfo | null {
  const lines = nonEmpty(text);
  if (lines.length < 2) return null;

  // 1. Markdown / pipe tables.
  const pipeLines = lines.filter((line) => line.includes('|'));
  if (pipeLines.length >= 2) {
    const rows: string[][] = [];
    for (const line of pipeLines) {
      const trimmed = line.trim();
      // Separator row like | --- | :---: |
      if (trimmed.includes('-') && /^\|?[\s:|-]+\|?$/.test(trimmed)) continue;
      const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '');
      const cells = inner.split('|').map((cell) => cell.trim());
      if (cells.length >= 2) rows.push(cells);
    }
    const table = consistentTable(rows, 'pipe', 2, 0.6);
    if (table) return table;
  }

  // 2. Tab separated (spreadsheets, terminals).
  const tabCandidates = lines
    .map((line) => line.replace(/^\s+|\s+$/g, '').split('\t'))
    .filter((cells) => cells.length >= 2);
  const tabTable = consistentTable(tabCandidates, 'tab', 2, 0.6);
  if (tabTable) return tabTable;

  // 3. Columns separated by two or more spaces (OCR output with preserved gaps).
  const spaceCandidates = lines
    .map((line) => line.trim().split(/[ \t]{2,}/))
    .filter((cells) => cells.length >= 2);
  const spaceTable = consistentTable(spaceCandidates, 'spaces', 2, 0.6);
  if (spaceTable) return spaceTable;

  // 4. Comma separated tables: require 3+ rows with the same shape so ordinary
  //    prose with commas is not mistaken for a table.
  const commaCandidates = lines
    .filter((line) => line.includes(','))
    .map((line) => parseCsvLine(line));
  const commaTable = consistentTable(
    commaCandidates.filter((cells) => cells.length >= 2),
    'comma',
    3,
    0.7,
  );
  if (commaTable) return commaTable;

  return null;
}

// ---------------------------------------------------------------------------
// code detection
// ---------------------------------------------------------------------------

const KEYWORD_START =
  /^\s*(?:def\s+\w+\s*[:(]|class\s+\w+|function\b|func\s+\w+|fn\s+\w+|const\s+\w+\s*=|let\s+\w+\s*=|var\s+\w+\s*=|import\s+|from\s+\w+\s+import|package\s+\w+|using\s+namespace|#include\b|#!|public\s+|private\s+|protected\s+|static\s+|export\s+|interface\s+\w+|struct\s+\w+|enum\s+\w+|namespace\s+\w+)/m;
const SQL_LIKE = /\b(?:SELECT\b[\s\S]{1,200}?\bFROM\b|INSERT\s+INTO\b|UPDATE\b[\s\S]{1,120}?\bSET\b|DELETE\s+FROM\b|CREATE\s+TABLE\b)/i;
const SHELL_COMMAND =
  /^\s*(?:npm|pnpm|yarn|npx|git|docker|pip3?|python3?|node|curl|wget|sudo|apt|brew|cd|ls|echo|mkdir|chmod|grep)\s+\S/m;
const SHELL_PROMPT = /^\s*\$\s+\S/m;
const OPERATORS = /=>|===|!==|::|->|:=|\+\+|&&|\|\|/;
const HTML_TAG = /<\/?[a-z][\w:-]*(?:\s[^<>]*)?\/?>/i;
const HTML_CLOSE = /<\/[a-z][\w:-]*>/i;

function looksLikeJson(text: string): boolean {
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed) || !/[\]}]$/.test(trimmed)) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

function looksLikeHtml(text: string): boolean {
  return /<!doctype\s+html/i.test(text) || (HTML_TAG.test(text) && HTML_CLOSE.test(text));
}

function detectCodeLanguage(text: string, flags: { json: boolean; html: boolean }): string | undefined {
  const trimmed = text.trim();
  if (flags.json) return 'json';
  if (flags.html) return 'html';
  if (/^\s*<\?php/i.test(trimmed)) return 'php';
  if (SQL_LIKE.test(trimmed)) return 'sql';
  if (/^\s*#include\b/m.test(trimmed) || /\bstd::/.test(trimmed) || /\busing\s+namespace\s+std\b/.test(trimmed)) return 'cpp';
  if (
    /^\s*def\s+\w+\s*\(/m.test(trimmed) ||
    /^\s*from\s+\w+\s+import\b/m.test(trimmed) ||
    /\bself\./.test(trimmed) ||
    (/\bprint\(/.test(trimmed) && !/[;{}]/.test(trimmed))
  ) {
    return 'python';
  }
  if (/\bfn\s+\w+\s*\(/.test(trimmed) || /\blet\s+mut\b/.test(trimmed) || /\buse\s+std::/.test(trimmed) || /println!\(/.test(trimmed)) {
    return 'rust';
  }
  if (/\bpackage\s+main\b/.test(trimmed) && /\bfunc\s+\w+/.test(trimmed)) return 'go';
  if (/\bpublic\s+(?:static\s+)?(?:class|void)\b/.test(trimmed) || /\bSystem\.out\.print/.test(trimmed)) return 'java';
  if (
    /\b(?:const|let|var)\s+\w+\s*=/.test(trimmed) ||
    /=>/.test(trimmed) ||
    /\bfunction\s+\w*\s*\(/.test(trimmed) ||
    /console\.log/.test(trimmed)
  ) {
    return 'javascript';
  }
  if (/^\s*[.#]?[\w-]+\s*\{[^}]*:[^}]*\}/m.test(trimmed)) return 'css';
  if (SHELL_PROMPT.test(trimmed) || SHELL_COMMAND.test(trimmed) || /^#!.*\b(?:ba|z|fi)?sh\b/.test(trimmed)) return 'bash';
  return undefined;
}

function detectCode(text: string): { language?: string } | null {
  const lines = nonEmpty(text);
  if (!lines.length) return null;
  const json = looksLikeJson(text);
  const html = looksLikeHtml(text);
  let score = 0;
  let strong = false;

  if (json) {
    score += 4;
    strong = true;
  }
  if (html) {
    score += 4;
    strong = true;
  }
  const keywordHits = text.match(new RegExp(KEYWORD_START.source, 'gm'));
  if (keywordHits && keywordHits.length) {
    score += Math.min(3, 1 + keywordHits.length * 0.5);
    strong = true;
  }
  if (SQL_LIKE.test(text)) {
    score += 2;
    strong = true;
  }
  if (SHELL_PROMPT.test(text)) {
    score += 2;
    strong = true;
  }
  const shellLines = lines.filter((line) => SHELL_COMMAND.test(line)).length;
  if (shellLines > 0 && shellLines / lines.length >= 0.5) score += 1;
  if (OPERATORS.test(text)) score += 1;
  if (/\b(?:console\.log|System\.out\.print|fmt\.Print|printf?\(|print\(|println!?\()/.test(text)) {
    score += 1;
    strong = true;
  }
  const brackety = lines.filter((line) => /[{};]\s*$/.test(line)).length;
  if (brackety > 0 && brackety / lines.length >= 0.4) {
    score += 1;
    strong = true;
  }
  const indented = lines.filter((line) => /^(?: {2,}|\t)\S/.test(line)).length;
  if (lines.length >= 2 && indented > 0 && indented / lines.length >= 0.3 && /[=(){}:;[\]]/.test(text)) {
    score += 1;
  }
  if (!strong || score < 2) return null;
  return { language: detectCodeLanguage(text, { json, html }) };
}

// ---------------------------------------------------------------------------
// public API
// ---------------------------------------------------------------------------

/** Detect whether the text looks like a table, a code block (and language), or plain text. */
export function detectFormat(input: string): FormatDetection {
  const text = (input ?? '').replace(/\r\n?/g, '\n');
  if (!text.trim()) return { kind: 'text' };
  const table = detectTable(text);
  if (table) return { kind: 'table', table };
  const code = detectCode(text);
  if (code) return { kind: 'code', language: code.language };
  return { kind: 'text' };
}

/** Join the whole text into one line with all whitespace runs collapsed to single spaces. */
export function toOneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Wrap text in a backtick fence with the detected language; the fence grows if the text contains backticks. */
export function codeFence(text: string, language?: string): string {
  const body = text.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
  let ticks = '```';
  while (body.includes(ticks)) ticks += '`';
  return `${ticks}${language ?? ''}\n${body}\n${ticks}`;
}

/** Render rows as a GitHub-flavoured Markdown table (first row becomes the header). */
export function markdownTable(rows: string[][]): string {
  if (!rows.length) return '';
  const columns = Math.max(...rows.map((row) => row.length));
  const normalised = rows.map((row) =>
    Array.from({ length: columns }, (_, index) => (row[index] ?? '').replace(/\|/g, '\\|').trim()),
  );
  const header = `| ${normalised[0].join(' | ')} |`;
  const separator = `| ${normalised[0].map(() => '---').join(' | ')} |`;
  const body = normalised.slice(1).map((row) => `| ${row.join(' | ')} |`);
  return [header, separator, ...body].join('\n');
}

/**
 * Convert text to Markdown using format detection:
 * code becomes a fenced code block, tables become Markdown tables, and plain
 * text is passed through with normalised line endings.
 */
export function toMarkdown(text: string, detection: FormatDetection = detectFormat(text)): string {
  if (detection.kind === 'code') return codeFence(text, detection.language);
  if (detection.kind === 'table' && detection.table) return markdownTable(detection.table.rows);
  return text.replace(/\r\n?/g, '\n').trim();
}

function csvField(value: string): string {
  const cell = value ?? '';
  return /[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

/**
 * Convert text to CSV. Table-like captures keep their detected rows and
 * columns; anything else becomes one column with one record per non-empty line.
 */
export function toCsv(text: string, detection: FormatDetection = detectFormat(text)): string {
  let rows: string[][];
  if (detection.kind === 'table' && detection.table) {
    rows = detection.table.rows;
  } else {
    rows = text
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => [line]);
  }
  if (!rows.length) return '';
  return `${rows.map((row) => row.map(csvField).join(',')).join('\r\n')}\r\n`;
}
