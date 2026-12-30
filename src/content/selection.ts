/**
 * QuickOCR selection overlay (content script).
 *
 * Injected on demand into the page. The user drags a rectangle over the text,
 * the overlay hides itself, the service worker takes a screenshot, and the
 * crop is sent to the offline engine. The result appears in a card that can be
 * edited, copied or saved.
 *
 * Design notes that matter for correctness:
 *   - All UI lives in a Shadow DOM so page CSS cannot restyle the overlay and
 *     the overlay cannot leak styles into the page.
 *   - The host is hidden and we wait for two paint frames before the screenshot,
 *     so none of our pixels end up in the image that is read.
 *   - Every recognition has a job id. Cancelling or re-arming bumps the id, so a
 *     late result from an abandoned job is dropped instead of popping up.
 *   - The crop is computed in screenshot pixels (screenshot width / viewport
 *     width), which stays exact across zoom levels and display scales.
 *   - The magnifier loupe draws from a screenshot taken while the overlay is
 *     transparent (opacity 0) so it never contains overlay pixels and never
 *     breaks pointer handling while it is being fetched.
 *
 * This file is built as a classic IIFE (vite.content.config.ts): it must not
 * import anything that ends up in a shared chunk.
 */

import { MSG, TARGET, type CaptureMode } from '../lib/protocol';
import {
  DEFAULT_PREFS,
  DEFAULT_PREPROCESS,
  normalizePrefs,
  type DocumentProfile,
  type OCRResult,
  type QualityReport,
  type RecognitionPrefs,
  type SnapMode,
} from '../lib/types';
import {
  createTranslator,
  isUiLanguagePref,
  type MessageKey,
  type Translator,
  type UiLanguageCode,
  type UiLanguagePref,
} from '../lib/i18n';
import { OCR_LANGUAGES, ocrLanguageName } from '../lib/languages';
import { accentOption } from '../lib/appearance';
import { findSiteRule, siteBehaviour } from '../lib/siteRules';
import { analyseImage, planEnhancement, type EnhancementPlan } from '../lib/imaging';
import { detectFormat, toCsv, toMarkdown, toOneLine, type FormatDetection } from '../lib/formats';
import { buildDocx, DOCX_MIME } from '../lib/export';
import {
  SNAP_TOLERANCE,
  buildSnapCandidates,
  collectTextGeometry,
  nearestEdge,
  type TextGeometry,
} from './textGeometry';

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

type Phase = 'idle' | 'ready' | 'busy' | 'result';
type Handle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';
type Tone = 'info' | 'ok' | 'warn' | 'error';

interface ProgressPayload {
  stage?: string;
  progress?: number;
  status?: string;
}

interface IncomingMessage {
  type?: string;
  target?: string;
  requestId?: string;
  progress?: ProgressPayload;
  multi?: boolean;
  mode?: string;
}

interface OpenOptions {
  multi?: boolean;
  capture?: CaptureMode;
}

type PendingAction = { kind: 'select'; multi?: boolean } | { kind: 'capture'; mode: CaptureMode };

interface SettingsSnapshot {
  autoRead: boolean;
  autoCopy: boolean;
  snapMode: SnapMode;
  rememberSelection: boolean;
  showMagnifier: boolean;
}

interface DragState {
  mode: 'new' | 'move' | Handle;
  startX: number;
  startY: number;
  /** Anchor (new drags) pre-snapped to nearby text edges. */
  snappedStartX: number;
  snappedStartY: number;
  origin: Rect | null;
}

interface RememberedEntry {
  x: number;
  y: number;
  width: number;
  height: number;
  updatedAt?: number;
}

interface HistoryEntry {
  id: string;
  text: string;
  confidence: number;
  timestamp: number;
}

interface EditSnapshot {
  html: string;
  start: number;
  end: number;
}

interface LastCapture {
  kind: 'single' | 'multi' | 'window' | 'page';
  crops: string[];
  profile: DocumentProfile;
  language: string;
}

interface ResultCardState {
  card: HTMLElement;
  pinBtn: HTMLButtonElement;
  body: HTMLElement;
  counts: HTMLElement;
  formatPill: HTMLElement;
  legend: HTMLElement;
  undoBtn: HTMLButtonElement;
  redoBtn: HTMLButtonElement;
  sideBtn: HTMLButtonElement;
  optionsRow: HTMLElement;
  translateSelect: HTMLSelectElement;
  translateBtn: HTMLButtonElement;
  translateNotice: HTMLElement;
  translationTitle: HTMLElement;
  translationText: HTMLElement;
  translationPanel: HTMLElement;
  rereadSelect: HTMLSelectElement | null;
  rereadLangSelect: HTMLSelectElement | null;
  rereadBtn: HTMLButtonElement | null;
  copyState: HTMLElement;
  setCopyState: (tone: 'ok' | 'warn', message: string) => void;
  edits: EditSnapshot[];
  editIndex: number;
  lastEditAt: number;
  baselineTokens: string[];
  learnTimer: ReturnType<typeof setTimeout> | null;
  activeOptions: 'copy' | 'send' | 'export' | null;
  lastFormat: FormatDetection;
  hasImage: boolean;
}

const MIN_SELECTION = 8;
const HANDLE_HIT = 9;
const CAPTURE_RETRIES = 3;
const CAPTURE_RETRY_DELAY_MS = 700;
const RECOGNISE_TIMEOUT_MS = 240_000;
const HOST_ID = 'quickocr-host';
const LAST_SELECTION_KEY = 'lastSelections';
const MAX_REMEMBERED_PAGES = 80;
const SNAP_CYCLE: readonly SnapMode[] = ['lines', 'blocks', 'off'];
const LOUPE_WIDTH = 148;
const LOUPE_VIEW_HEIGHT = 110;
const LOUPE_ZOOM = 5;
const LOUPE_OFFSET = 18;
const MAX_PAGE_CAPTURES = 48;
const MAX_CANVAS_SIDE = 32767;
const MAX_CANVAS_AREA = 120_000_000;
const HISTORY_KEY = 'readHistory';
const MAX_HISTORY = 12;
const CORRECTIONS_KEY = 'wordCorrections';
const MAX_CORRECTIONS = 500;
const TRANSLATION_TARGET_KEY = 'translationTarget';
const WALKTHROUGH_KEY = 'walkthroughSeen';
/** Words below this confidence (0-100) are highlighted in the result card. */
const LOW_WORD_THRESHOLD = 75;
const EDIT_GROUP_MS = 600;
const LEARN_DEBOUNCE_MS = 700;
const MAX_EDIT_HISTORY = 100;

const TRANSLATION_LANGUAGES: ReadonlyArray<{ code: string; tag: string; englishName: string }> = [
  { code: 'en', tag: 'en', englishName: 'English' },
  { code: 'de', tag: 'de', englishName: 'German' },
  { code: 'hi', tag: 'hi', englishName: 'Hindi' },
  { code: 'es', tag: 'es', englishName: 'Spanish' },
  { code: 'fr', tag: 'fr', englishName: 'French' },
  { code: 'it', tag: 'it', englishName: 'Italian' },
  { code: 'pt', tag: 'pt', englishName: 'Portuguese' },
  { code: 'nl', tag: 'nl', englishName: 'Dutch' },
  { code: 'ru', tag: 'ru', englishName: 'Russian' },
  { code: 'uk', tag: 'uk', englishName: 'Ukrainian' },
  { code: 'tr', tag: 'tr', englishName: 'Turkish' },
  { code: 'pl', tag: 'pl', englishName: 'Polish' },
  { code: 'sv', tag: 'sv', englishName: 'Swedish' },
  { code: 'ar', tag: 'ar', englishName: 'Arabic' },
  { code: 'zh-CN', tag: 'zh-Hans', englishName: 'Chinese (Simplified)' },
  { code: 'zh-TW', tag: 'zh-Hant', englishName: 'Chinese (Traditional)' },
  { code: 'ja', tag: 'ja', englishName: 'Japanese' },
  { code: 'ko', tag: 'ko', englishName: 'Korean' },
];

const HANDLES: Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

const STYLE = `
:host {
  all: initial;
  --qo-accent: #5b5cf0;
  --qo-accent-strong: #4a4bd6;
  --qo-accent-ink: #ffffff;
  --qo-accent-soft: #8b8cff;
  --qo-accent-ring: rgba(91, 92, 240, 0.2);
  --qo-sponsor: #bf3989;
  --qo-sponsor-hover: #a62d77;
  /* Light theme (also used until the resolved theme attribute is set). */
  --qo-surface: #ffffff;
  --qo-surface-2: #f5f6fa;
  --qo-ink: #0f172a;
  --qo-muted: #5b6475;
  --qo-border: rgba(15, 23, 42, 0.1);
  --qo-chip: #eef0f6;
  --qo-warn-bg: #fff4d6;
  --qo-warn-ink: #8a4b00;
  --qo-ok-bg: #dcf7e6;
  --qo-ok-ink: #14532d;
  --qo-glass: rgba(255, 255, 255, 0.94);
  --qo-glass-hover: rgba(255, 255, 255, 1);
  --qo-glass-ink: #0f172a;
  --qo-glass-muted: rgba(15, 23, 42, 0.62);
  --qo-glass-btn: rgba(15, 23, 42, 0.07);
  --qo-glass-btn-hover: rgba(15, 23, 42, 0.13);
  --qo-kbd-bg: rgba(15, 23, 42, 0.09);
  --qo-shadow: 0 24px 56px -16px rgba(15, 23, 42, 0.35), 0 2px 8px rgba(15, 23, 42, 0.12);
  --qo-low-bg: rgba(245, 158, 11, 0.28);
  --qo-low-line: #d97706;
  --qo-font: ui-sans-serif, system-ui, -apple-system, "Segoe UI Variable", "Segoe UI", Roboto, "Noto Sans Devanagari", "Nirmala UI", sans-serif;
  --qo-mono: ui-monospace, "Cascadia Mono", "SFMono-Regular", Consolas, "Liberation Mono", monospace;
  font-family: var(--qo-font);
  font-size: 13px;
  line-height: 1.4;
  color: var(--qo-ink);
  -webkit-font-smoothing: antialiased;
}
:host([data-qo-theme="dark"]) {
  --qo-surface: #141a26;
  --qo-surface-2: #0e1420;
  --qo-ink: #e7ebf3;
  --qo-muted: #98a2b3;
  --qo-border: rgba(148, 163, 184, 0.18);
  --qo-chip: #1f2838;
  --qo-warn-bg: #3b2c0b;
  --qo-warn-ink: #fcd34d;
  --qo-ok-bg: #0f2e1d;
  --qo-ok-ink: #86efac;
  --qo-glass: rgba(17, 24, 39, 0.9);
  --qo-glass-hover: rgba(17, 24, 39, 0.98);
  --qo-glass-ink: #f8fafc;
  --qo-glass-muted: rgba(248, 250, 252, 0.68);
  --qo-glass-btn: rgba(255, 255, 255, 0.12);
  --qo-glass-btn-hover: rgba(255, 255, 255, 0.2);
  --qo-kbd-bg: rgba(255, 255, 255, 0.12);
  --qo-shadow: 0 24px 56px -16px rgba(0, 0, 0, 0.7), 0 2px 8px rgba(0, 0, 0, 0.4);
  --qo-low-bg: rgba(245, 158, 11, 0.24);
  --qo-low-line: #fbbf24;
}
*, *::before, *::after { box-sizing: border-box; }
.stage {
  position: fixed;
  inset: 0;
  z-index: 2147483646;
  cursor: crosshair;
  touch-action: none;
  user-select: none;
  background: rgba(15, 23, 42, 0.32);
}
.stage.has-selection, .stage.is-busy, .stage.is-result, .stage.multi { background: transparent; }
.stage.is-busy, .stage.is-result { cursor: default; }
.stage.pinned, .stage.pinned * { pointer-events: none !important; }
.dim {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: none;
  pointer-events: none;
}
.area-layer { position: absolute; inset: 0; pointer-events: none; }
.marea {
  position: absolute;
  border: 2px solid var(--qo-accent);
  border-radius: 4px;
  background: color-mix(in srgb, var(--qo-accent) 12%, transparent);
  pointer-events: none;
}
.marea-badge {
  position: absolute;
  left: -2px;
  top: -2px;
  transform: translateY(-100%);
  padding: 1px 7px;
  border-radius: 6px 6px 6px 0;
  background: var(--qo-accent);
  color: var(--qo-accent-ink);
  font: 700 11px/1.5 var(--qo-mono);
  white-space: nowrap;
}
.marea.edge-top .marea-badge { left: 2px; top: 2px; transform: none; border-radius: 6px; }
.marea-remove {
  position: absolute;
  right: -10px;
  top: -10px;
  width: 20px;
  height: 20px;
  padding: 0;
  display: grid;
  place-items: center;
  border-radius: 50%;
  border: 2px solid #fff;
  background: #ef4444;
  color: #fff;
  font: 700 12px/1 var(--qo-font);
  cursor: pointer;
  pointer-events: auto;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.3);
}
.marea-remove:hover { background: #dc2626; }
.marea.edge-top .marea-remove { top: auto; bottom: -10px; }
.box {
  position: absolute;
  display: none;
  border: 2px solid var(--qo-accent);
  border-radius: 4px;
  box-shadow: 0 0 0 9999px rgba(15, 23, 42, 0.42);
  cursor: move;
}
.stage.multi .box { box-shadow: none; border-style: dashed; }
.box.visible { display: block; }
.box::before, .box::after {
  content: "";
  position: absolute;
  pointer-events: none;
}
.box::before { left: 33.33%; right: 33.33%; top: 0; bottom: 0; border-left: 1px solid rgba(255,255,255,.3); border-right: 1px solid rgba(255,255,255,.3); }
.box::after { top: 33.33%; bottom: 33.33%; left: 0; right: 0; border-top: 1px solid rgba(255,255,255,.3); border-bottom: 1px solid rgba(255,255,255,.3); }
.handle {
  position: absolute;
  width: 10px;
  height: 10px;
  margin: -6px 0 0 -6px;
  border-radius: 3px;
  background: #fff;
  border: 2px solid var(--qo-accent);
  box-shadow: 0 1px 3px rgba(0,0,0,.3);
}
.handle[data-h="nw"] { left: 0; top: 0; cursor: nwse-resize; }
.handle[data-h="n"]  { left: 50%; top: 0; cursor: ns-resize; }
.handle[data-h="ne"] { left: 100%; top: 0; cursor: nesw-resize; }
.handle[data-h="e"]  { left: 100%; top: 50%; cursor: ew-resize; }
.handle[data-h="se"] { left: 100%; top: 100%; cursor: nwse-resize; }
.handle[data-h="s"]  { left: 50%; top: 100%; cursor: ns-resize; }
.handle[data-h="sw"] { left: 0; top: 100%; cursor: nesw-resize; }
.handle[data-h="w"]  { left: 0; top: 50%; cursor: ew-resize; }
.snap-guide {
  position: absolute;
  display: none;
  pointer-events: none;
  background: var(--qo-accent-soft);
  box-shadow: 0 0 0 1px rgba(15, 23, 42, 0.45);
  z-index: 2;
}
.snap-guide.v { top: 0; bottom: 0; width: 1px; }
.snap-guide.h { left: 0; right: 0; height: 1px; }
.size {
  position: absolute;
  display: none;
  padding: 4px 9px;
  border-radius: 10px;
  background: var(--qo-glass);
  color: var(--qo-glass-ink);
  font: 600 11px/1.4 var(--qo-mono);
  white-space: nowrap;
  pointer-events: none;
  max-width: 360px;
}
.size.visible { display: block; }
.size-dims { white-space: nowrap; }
.size-enhance { margin-top: 2px; font: 500 10.5px/1.35 var(--qo-font); color: var(--qo-glass-muted); white-space: normal; }
.size-enhance[hidden] { display: none; }
.glass {
  position: fixed;
  z-index: 2147483647;
  background: var(--qo-glass);
  color: var(--qo-glass-ink);
  border-radius: 14px;
  box-shadow: var(--qo-shadow);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
}
.bar {
  display: none;
  align-items: center;
  gap: 6px;
  padding: 6px;
  max-width: calc(100vw - 16px);
}
.bar.visible { display: flex; }
.lang-select {
  position: fixed;
  bottom: 24px;
  left: 16px;
  z-index: 2147483647;
  height: 34px;
  max-width: 170px;
  padding: 0 12px;
  border: 0;
  border-radius: 999px;
  background: var(--qo-glass);
  color: var(--qo-glass-ink);
  font: 600 12px var(--qo-font);
  cursor: pointer;
  box-shadow: var(--qo-shadow);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
}
.lang-select:hover { background: var(--qo-glass-hover); }
.lang-select.overridden { box-shadow: inset 0 0 0 1.5px var(--qo-accent-soft), var(--qo-shadow); }
.lang-select option { color: #0f172a; background: #ffffff; }
.lang-select:focus-visible { outline: 2px solid var(--qo-accent); outline-offset: 2px; }
.hint {
  left: 50%;
  bottom: 24px;
  transform: translateX(-50%);
  display: none;
  padding: 10px 16px;
  align-items: center;
  gap: 16px;
  white-space: nowrap;
  color: var(--qo-glass-muted);
  pointer-events: none;
  max-width: calc(100vw - 24px);
  overflow: hidden;
}
.hint.visible { display: flex; }
.hint b { color: var(--qo-glass-ink); font-weight: 600; }
kbd {
  font: 600 11px var(--qo-mono);
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--qo-kbd-bg);
  color: var(--qo-glass-ink);
}
.progress {
  top: 20px;
  left: 50%;
  transform: translateX(-50%);
  display: none;
  min-width: 300px;
  max-width: min(440px, calc(100vw - 32px));
  padding: 12px 14px;
}
.progress.visible { display: block; }
.progress-row { display: flex; align-items: center; gap: 10px; }
.progress-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.progress-pct { font: 600 11px var(--qo-mono); color: var(--qo-glass-muted); }
.track { margin-top: 10px; height: 4px; border-radius: 4px; background: var(--qo-glass-btn); overflow: hidden; }
.fill { height: 100%; width: 0%; border-radius: inherit; background: linear-gradient(90deg, var(--qo-accent-soft), var(--qo-accent)); transition: width .25s ease; }
.toast {
  position: fixed;
  left: 50%;
  bottom: 24px;
  transform: translateX(-50%);
  z-index: 2147483647;
  max-width: min(520px, calc(100vw - 32px));
  padding: 10px 16px;
  border-radius: 12px;
  background: var(--qo-glass);
  color: var(--qo-glass-ink);
  box-shadow: var(--qo-shadow);
  pointer-events: none;
  opacity: 0;
  transition: opacity .2s ease;
}
.toast.visible { opacity: 1; }
.toast[data-tone="ok"] { box-shadow: inset 3px 0 0 #22c55e, var(--qo-shadow); }
.toast[data-tone="warn"] { box-shadow: inset 3px 0 0 #f59e0b, var(--qo-shadow); }
.toast[data-tone="error"] { box-shadow: inset 3px 0 0 #ef4444, var(--qo-shadow); }
.toast[data-tone="info"] { box-shadow: inset 3px 0 0 var(--qo-accent), var(--qo-shadow); }
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 12px;
  border: 0;
  border-radius: 9px;
  cursor: pointer;
  font: 600 12.5px var(--qo-font);
  white-space: nowrap;
  transition: background .15s ease, transform .05s ease;
}
.btn:active { transform: translateY(1px); }
.btn:focus-visible, .icon-btn:focus-visible, .marea-remove:focus-visible, .text:focus-visible, .sheet-close:focus-visible, .history-chip:focus-visible { outline: 2px solid var(--qo-accent); outline-offset: 2px; }
.btn-primary { background: var(--qo-accent); color: var(--qo-accent-ink); }
.btn-primary:hover { background: var(--qo-accent-strong); }
.btn-glass { background: var(--qo-glass-btn); color: var(--qo-glass-ink); }
.btn-glass:hover { background: var(--qo-glass-btn-hover); }
.btn-soft { background: var(--qo-chip); color: var(--qo-ink); }
.btn-soft:hover { filter: brightness(0.96); }
.btn.sponsor-btn { background: var(--qo-sponsor); color: #fff; font-weight: 700; }
.btn.sponsor-btn:hover { background: var(--qo-sponsor-hover); }
.sponsor-btn svg { width: 12px; height: 12px; flex: none; display: block; fill: currentColor; }
.btn:disabled { opacity: .5; cursor: default; }
.icon-btn {
  display: inline-grid;
  place-items: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font: 500 15px var(--qo-font);
  cursor: pointer;
  opacity: .75;
}
.icon-btn:hover { opacity: 1; background: rgba(127,127,127,.16); }
.result {
  position: fixed;
  right: 20px;
  bottom: 20px;
  z-index: 2147483647;
  width: min(470px, calc(100vw - 32px));
  max-height: min(88vh, 840px);
  display: none;
  flex-direction: column;
  border-radius: 16px;
  background: var(--qo-surface);
  color: var(--qo-ink);
  border: 1px solid var(--qo-border);
  box-shadow: var(--qo-shadow);
  overflow: hidden;
}
.result.visible { display: flex; }
.result.wide { width: min(900px, calc(100vw - 32px)); }
.result.busy { opacity: .82; pointer-events: none; }
.result-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 12px 8px 8px 16px;
  cursor: grab;
  user-select: none;
  flex: none;
}
.result-title { flex: 1; font-weight: 700; font-size: 14px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pin-btn svg { width: 15px; height: 15px; display: block; }
.pin-btn.active { color: var(--qo-accent); background: var(--qo-accent-ring); opacity: 1; }
.result-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; }
.pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--qo-chip);
  color: var(--qo-muted);
  font: 600 11px var(--qo-mono);
  white-space: nowrap;
}
.pill.ok { background: var(--qo-ok-bg); color: var(--qo-ok-ink); }
.pill.warn { background: var(--qo-warn-bg); color: var(--qo-warn-ink); }
.meta { display: flex; flex-wrap: wrap; gap: 6px; padding: 10px 16px 0; }
.notice {
  margin: 10px 12px 0;
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--qo-warn-bg);
  color: var(--qo-warn-ink);
  font-size: 12px;
}
.notice[hidden] { display: none; }
.result-main { display: flex; flex-direction: column; min-height: 0; }
.preview-pane { display: none; flex-direction: column; gap: 6px; min-width: 0; }
.result.wide .result-main { flex-direction: row; align-items: stretch; }
.result.wide .preview-pane { display: flex; flex: 0 0 42%; padding: 10px 0 10px 12px; }
.result.wide .result-main .text { flex: 1 1 58%; min-width: 0; max-height: 46vh; min-height: 220px; }
.preview-label { font: 600 10.5px var(--qo-font); color: var(--qo-muted); text-transform: uppercase; letter-spacing: .04em; }
.preview-pane img { display: block; max-width: 100%; max-height: 42vh; object-fit: contain; object-position: top left; border-radius: 10px; border: 1px solid var(--qo-border); background: var(--qo-surface-2); }
.text {
  margin: 10px 12px;
  padding: 12px 14px;
  min-height: 120px;
  max-height: 38vh;
  flex: 1 1 auto;
  overflow: auto;
  border-radius: 12px;
  border: 1px solid var(--qo-border);
  background: var(--qo-surface-2);
  color: var(--qo-ink);
  font: 400 13px/1.6 var(--qo-mono);
  white-space: pre-wrap;
  word-break: break-word;
  outline: none;
}
.text:focus { border-color: var(--qo-accent); box-shadow: 0 0 0 3px var(--qo-accent-ring); }
.low-word { background: var(--qo-low-bg); border-bottom: 2px solid var(--qo-low-line); border-radius: 2px; padding: 0 1px; }
.legend { display: flex; align-items: center; gap: 8px; margin: 0 16px 2px; color: var(--qo-muted); font-size: 11.5px; }
.legend[hidden] { display: none; }
.legend-swatch { flex: none; width: 14px; height: 10px; border-radius: 2px; background: rgba(245, 158, 11, 0.32); border-bottom: 2px solid #d97706; }
.result-tools { display: flex; flex-wrap: wrap; gap: 6px; padding: 0 12px; align-items: center; }
.btn-tool { height: 28px; padding: 0 9px; border-radius: 8px; font-size: 12px; }
.btn-tool.active { background: var(--qo-accent); color: var(--qo-accent-ink); }
.btn-tool:disabled { opacity: .45; cursor: default; }
.option-row { display: flex; flex-wrap: wrap; gap: 6px; padding: 6px 12px 0; }
.option-row[hidden] { display: none; }
.option-btn { height: 26px; padding: 0 10px; border-radius: 999px; border: 1px solid var(--qo-border); background: var(--qo-surface-2); color: var(--qo-ink); font: 600 11.5px var(--qo-font); cursor: pointer; white-space: nowrap; }
.option-btn:hover { border-color: var(--qo-accent); color: var(--qo-accent-strong); }
.option-btn:focus-visible { outline: 2px solid var(--qo-accent); outline-offset: 1px; }
.result-section-row { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; padding: 8px 12px 0; font-size: 12px; color: var(--qo-muted); }
.result-section-row .row-label { font-weight: 600; color: var(--qo-muted); }
.result-select { height: 28px; max-width: 170px; padding: 0 6px; border-radius: 8px; border: 1px solid var(--qo-border); background: var(--qo-surface-2); color: var(--qo-ink); font: 500 12px var(--qo-font); }
.result-select:focus-visible, .option-btn:focus-visible, .btn-tool:focus-visible, .history-copy:focus-visible { outline: 2px solid var(--qo-accent); outline-offset: 1px; }
.notice-inline { margin: 8px 12px 0; padding: 8px 10px; border-radius: 10px; background: var(--qo-warn-bg); color: var(--qo-warn-ink); font-size: 12px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.notice-inline[hidden] { display: none; }
.translation-panel { margin: 8px 12px 0; border: 1px solid var(--qo-border); border-radius: 10px; background: var(--qo-surface-2); overflow: hidden; }
.translation-panel[hidden] { display: none; }
.translation-head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; padding: 6px 8px; border-bottom: 1px solid var(--qo-border); font-size: 12px; font-weight: 600; }
.translation-title { flex: 1 1 100%; }
.translation-text { margin: 0; padding: 10px 12px; max-height: 150px; overflow: auto; white-space: pre-wrap; word-break: break-word; font: 400 13px/1.55 var(--qo-mono); color: var(--qo-ink); }
.result-foot {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 10px 12px 12px;
  border-top: 1px solid var(--qo-border);
  flex: none;
}
.result-foot .btn-primary { flex: 1 1 100%; }
.result-foot .btn-primary kbd {
  margin-left: 4px;
  padding: 0 5px;
  font-size: 10.5px;
  background: rgba(255,255,255,.2);
  border: 0;
  color: inherit;
}
.copy-state {
  display: none;
  align-items: center;
  gap: 8px;
  margin: 10px 12px 0;
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--qo-ok-bg);
  color: var(--qo-ok-ink);
  font-size: 12px;
  font-weight: 550;
}
.copy-state.visible { display: flex; }
.copy-state[data-tone="warn"] { background: var(--qo-warn-bg); color: var(--qo-warn-ink); }
.copy-state::before {
  content: "\\2713";
  flex: none;
  display: grid;
  place-items: center;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: currentColor;
  color: var(--qo-ok-bg);
  font-size: 10px;
  font-weight: 700;
}
.copy-state[data-tone="warn"]::before { content: "!"; color: var(--qo-warn-bg); }
.history-chip {
  position: fixed;
  top: 16px;
  right: 16px;
  z-index: 2147483647;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 12px;
  border: 0;
  border-radius: 999px;
  background: var(--qo-glass);
  color: var(--qo-glass-ink);
  font: 600 12px var(--qo-font);
  cursor: pointer;
  box-shadow: var(--qo-shadow);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
}
.history-chip:hover { background: var(--qo-glass-hover); }
.history-chip[hidden] { display: none; }
.history-panel {
  position: fixed;
  top: 58px;
  right: 16px;
  z-index: 2147483647;
  width: min(360px, calc(100vw - 32px));
  max-height: min(70vh, 540px);
  display: none;
  flex-direction: column;
  border-radius: 14px;
  background: var(--qo-surface);
  color: var(--qo-ink);
  border: 1px solid var(--qo-border);
  box-shadow: var(--qo-shadow);
  overflow: hidden;
}
.history-panel.visible { display: flex; }
.history-head { display: flex; align-items: center; gap: 6px; padding: 10px 8px 8px 14px; border-bottom: 1px solid var(--qo-border); }
.history-title { flex: 1; font-weight: 700; font-size: 13px; }
.history-list { overflow-y: auto; padding: 6px; display: flex; flex-direction: column; gap: 6px; }
.history-empty { padding: 14px 10px; color: var(--qo-muted); font-size: 12.5px; }
.history-item { border: 1px solid var(--qo-border); border-radius: 10px; padding: 8px 10px; background: var(--qo-surface-2); display: flex; flex-direction: column; gap: 6px; }
.history-text { font: 400 12.5px/1.45 var(--qo-mono); color: var(--qo-ink); white-space: pre-wrap; word-break: break-word; max-height: 66px; overflow: hidden; }
.history-item-foot { display: flex; align-items: center; gap: 8px; }
.history-meta { flex: 1; min-width: 0; color: var(--qo-muted); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.history-copy { height: 24px; padding: 0 10px; border-radius: 7px; border: 0; background: var(--qo-chip); color: var(--qo-ink); font: 600 11.5px var(--qo-font); cursor: pointer; }
.history-copy:hover { filter: brightness(.95); }
.loupe {
  position: fixed;
  left: 0;
  top: 0;
  z-index: 2147483647;
  display: none;
  width: ${LOUPE_WIDTH}px;
  border-radius: 12px;
  overflow: hidden;
  border: 2px solid var(--qo-accent);
  background: #0b1020;
  box-shadow: var(--qo-shadow);
  pointer-events: none;
}
.loupe.visible { display: block; }
.loupe canvas { display: block; width: ${LOUPE_WIDTH}px; height: ${LOUPE_VIEW_HEIGHT}px; image-rendering: pixelated; }
.loupe-meta {
  padding: 4px 8px;
  background: var(--qo-glass);
  color: var(--qo-glass-ink);
  font: 600 11px/1.35 var(--qo-mono);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  text-align: center;
}
/* ---- motion (disabled under prefers-reduced-motion below) ---- */
@keyframes qo-card-in { from { opacity: 0; transform: translateY(10px) scale(.985); } to { opacity: 1; transform: none; } }
@keyframes qo-fade-in { from { opacity: 0; } to { opacity: 1; } }
@keyframes qo-box-in { from { opacity: 0; box-shadow: 0 0 0 6px var(--qo-accent-ring); } to { opacity: 1; } }
@keyframes qo-reveal { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: none; } }
.stage { animation: qo-fade-in .14s ease-out; }
.box { transition: left .12s cubic-bezier(.2,.8,.2,1), top .12s cubic-bezier(.2,.8,.2,1), width .12s cubic-bezier(.2,.8,.2,1), height .12s cubic-bezier(.2,.8,.2,1), opacity .12s ease; }
.stage.dragging .box { transition: none; }
.box.visible { animation: qo-box-in .16s ease-out; }
.handle { transition: transform .12s ease; }
.box:hover .handle, .stage.dragging .handle { transform: scale(1.12); }
.marea { animation: qo-box-in .16s ease-out; }
.size { transition: opacity .12s ease; }
.glass { transition: background-color .2s ease, color .2s ease; }
.result { transition: width .2s cubic-bezier(.2,.8,.2,1), background-color .2s ease, border-color .2s ease, color .2s ease, opacity .15s ease; }
.result.visible { animation: qo-card-in .18s cubic-bezier(.2,.8,.2,1); }
.translation-panel:not([hidden]), .notice-inline:not([hidden]), .option-row:not([hidden]) { animation: qo-reveal .16s ease-out; }
.history-panel.visible { animation: qo-card-in .16s cubic-bezier(.2,.8,.2,1); }
.toast { transform: translateX(-50%) translateY(6px); transition: opacity .2s ease, transform .2s ease; }
.toast.visible { transform: translateX(-50%) translateY(0); }

/* ---- top-right status cluster: offline indicator + close button ---- */
.top-right {
  position: fixed;
  top: 16px;
  right: 16px;
  z-index: 2147483647;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  max-width: calc(100vw - 32px);
  pointer-events: none;
}
.offline-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 11px;
  border-radius: 999px;
  background: var(--qo-glass);
  color: var(--qo-glass-ink);
  font: 600 11.5px var(--qo-font);
  box-shadow: var(--qo-shadow);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  pointer-events: none;
  white-space: nowrap;
  transition: background-color .2s ease, color .2s ease;
}
.offline-dot { width: 7px; height: 7px; border-radius: 50%; background: #22c55e; box-shadow: 0 0 0 3px rgba(34, 197, 94, 0.22); flex: none; }
.offline-pill { gap: 6px; }
.offline-pill .offline-dot { width: 6px; height: 6px; box-shadow: none; }
.engine-pill { background: var(--qo-accent-ring); color: var(--qo-accent-strong); }
.history-chip { top: 54px; }
.history-panel { top: 96px; }

/* ---- always-available close button ---- */
.close-chip {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 34px;
  padding: 0 14px 0 11px;
  border: 0;
  border-radius: 999px;
  background: var(--qo-glass);
  color: var(--qo-glass-ink);
  font: 600 12px var(--qo-font);
  cursor: pointer;
  pointer-events: auto;
  box-shadow: var(--qo-shadow);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  white-space: nowrap;
  transition: background-color .15s ease, transform .05s ease;
}
.close-chip:hover { background: var(--qo-glass-hover); }
.close-chip:active { transform: translateY(1px); }
.close-chip:focus-visible { outline: 2px solid var(--qo-accent); outline-offset: 2px; }
.close-chip-x { font-size: 13px; line-height: 1; opacity: .85; }
.close-chip[hidden] { display: none; }

/* ---- compact result card ---- */
.result.compact { right: 8px; bottom: 8px; width: min(350px, calc(100vw - 16px)); max-height: calc(100vh - 16px); border-radius: 12px; }
.result.compact.wide { width: min(680px, calc(100vw - 16px)); }
.result.compact .result-head { padding: 8px 6px 6px 12px; gap: 4px; }
.result.compact .result-title { font-size: 12.5px; }
.result.compact .meta { padding: 6px 10px 0; gap: 3px; }
.result.compact .pill { padding: 1px 6px; font-size: 10px; }
.result.compact .notice { margin: 6px 8px 0; padding: 6px 8px; font-size: 11px; }
.result.compact .text { margin: 6px 8px; padding: 8px 10px; min-height: 74px; max-height: 30vh; font-size: 12px; line-height: 1.5; border-radius: 9px; }
.result.compact .legend { margin: 0 12px 2px; font-size: 10.5px; }
.result.compact .result-tools { padding: 0 8px; gap: 4px; }
.result.compact .btn-tool { height: 24px; padding: 0 7px; font-size: 11px; border-radius: 7px; }
.result.compact .option-row { padding: 5px 8px 0; gap: 4px; }
.result.compact .option-btn { height: 23px; padding: 0 8px; font-size: 10.5px; }
.result.compact .result-section-row { padding: 6px 8px 0; gap: 4px; font-size: 11px; }
.result.compact .result-select { height: 24px; font-size: 11px; max-width: 140px; }
.result.compact .translation-text { max-height: 100px; padding: 8px 10px; font-size: 12px; }
.result.compact .copy-state { margin: 6px 8px 0; padding: 6px 8px; font-size: 11px; }
.result.compact .result-foot { padding: 8px; gap: 4px; }
.result.compact .result-foot .btn { height: 28px; padding: 0 8px; font-size: 11.5px; border-radius: 8px; }
.result.compact .preview-pane img { max-height: 30vh; }

/* ---- sheets: first-run walkthrough and shortcut cheat sheet ---- */
.sheet-layer {
  position: fixed;
  inset: 0;
  z-index: 2147483647;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(15, 23, 42, 0.52);
  animation: qo-fade-in .16s ease-out;
}
.sheet-layer[hidden] { display: none; }
.sheet-card {
  width: min(500px, calc(100vw - 32px));
  max-height: calc(100vh - 40px);
  overflow-y: auto;
  padding: 20px 22px 18px;
  border-radius: 16px;
  background: var(--qo-surface);
  color: var(--qo-ink);
  border: 1px solid var(--qo-border);
  box-shadow: var(--qo-shadow);
  font-family: var(--qo-font);
  animation: qo-card-in .2s cubic-bezier(.2,.8,.2,1);
}
.sheet-card.cheatsheet-card { width: min(580px, calc(100vw - 32px)); }
.sheet-head { display: flex; align-items: flex-start; gap: 10px; margin-bottom: 4px; }
.sheet-heading { flex: 1; min-width: 0; }
.sheet-title { margin: 0; font-size: 18px; font-weight: 700; letter-spacing: -0.01em; }
.sheet-subtitle { margin: 4px 0 0; color: var(--qo-muted); font-size: 13px; }
.sheet-close {
  display: inline-grid;
  place-items: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--qo-muted);
  font: 500 15px var(--qo-font);
  cursor: pointer;
}
.sheet-close:hover { background: var(--qo-chip); color: var(--qo-ink); }
.walkthrough-steps { list-style: none; margin: 18px 0 0; padding: 0; display: grid; gap: 10px; }
.walkthrough-step { display: flex; gap: 12px; align-items: flex-start; padding: 10px 12px; border-radius: 12px; background: var(--qo-surface-2); border: 1px solid var(--qo-border); }
.step-num { flex: none; display: grid; place-items: center; width: 26px; height: 26px; border-radius: 50%; background: var(--qo-accent); color: var(--qo-accent-ink); font: 700 12px var(--qo-mono); }
.step-copy { min-width: 0; }
.step-copy b { display: block; font-size: 13.5px; margin-bottom: 2px; }
.step-copy span { display: block; color: var(--qo-muted); font-size: 12.5px; line-height: 1.45; }
.sheet-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
.sheet-actions .btn-primary { height: 34px; padding: 0 16px; }
.cheatsheet-list { display: grid; gap: 0; margin: 14px 0 0; padding: 0; }
.cheat-row { display: flex; align-items: center; gap: 12px; padding: 7px 4px; border-bottom: 1px dashed var(--qo-border); }
.cheat-row:last-child { border-bottom: 0; }
.cheat-keys { flex: 0 0 158px; display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
.cheat-keys kbd { background: var(--qo-chip); color: var(--qo-ink); border: 1px solid var(--qo-border); border-bottom-width: 2px; }
.cheat-keys .cheat-sep { color: var(--qo-muted); font-size: 11px; }
.cheat-label { flex: 1; min-width: 0; font-size: 12.5px; color: var(--qo-ink); }
.cheatsheet-note { margin: 12px 0 0; color: var(--qo-muted); font-size: 11.5px; }
@media (max-width: 520px) {
  .cheat-keys { flex-basis: 110px; }
  .sheet-card { padding: 16px; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition: none !important; animation: none !important; }
}
`;

interface QuickOcrScope {
  __QUICKOCR_LOADED__?: boolean;
  __QUICKOCR_INSTANCE__?: SelectionOverlay;
  __QUICKOCR_PENDING_ACTION__?: PendingAction;
}

class CancelledError extends Error {
  constructor() {
    super('Cancelled');
  }
}

class SelectionOverlay {
  private host: HTMLElement | null = null;
  private shadow: ShadowRoot | null = null;

  private stage!: HTMLElement;
  private dimSvg!: SVGSVGElement;
  private dimPath!: SVGPathElement;
  private areaLayer!: HTMLElement;
  private box!: HTMLElement;
  private guideV!: HTMLElement;
  private guideH!: HTMLElement;
  private sizeLabel!: HTMLElement;
  private sizeDims!: HTMLElement;
  private enhanceLine!: HTMLElement;
  private bar!: HTMLElement;
  private hint!: HTMLElement;
  private progress!: HTMLElement;
  private progressLabel!: HTMLElement;
  private progressPct!: HTMLElement;
  private progressFill!: HTMLElement;
  private cancelBtn!: HTMLButtonElement;
  private toast!: HTMLElement;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private result: HTMLElement | null = null;
  private readBtn!: HTMLButtonElement;
  private multiBtn!: HTMLButtonElement;
  private snapBtn!: HTMLButtonElement;
  private langSelect!: HTMLSelectElement;
  private redoBtn!: HTMLButtonElement;
  private closeBtn!: HTMLButtonElement;
  private closeChip!: HTMLButtonElement;
  private historyChip!: HTMLButtonElement;
  private historyPanel!: HTMLElement;
  private historyList!: HTMLElement;
  private historyTitle!: HTMLElement;
  private historyClearBtn!: HTMLButtonElement;
  private offlineChip!: HTMLElement;
  private sheet: 'walkthrough' | 'cheatsheet' | null = null;
  private walkthroughLayer: HTMLElement | null = null;
  private cheatsheetLayer: HTMLElement | null = null;
  private loupe!: HTMLElement;
  private loupeCanvas!: HTMLCanvasElement;
  private loupeMeta!: HTMLElement;

  private phase: Phase = 'idle';
  private rect: Rect | null = null;
  private areas: Rect[] = [];
  private multi = false;
  private keyboardDraft = false;
  /** True while the box is only the remembered selection from a previous visit. */
  private rectRestored = false;
  private jobId = 0;
  private requestId: string | null = null;
  private activeArea: { index: number; total: number } | null = null;
  private drag: DragState | null = null;
  private listening = false;
  private sessionToken = 0;
  private lastUsedSize: { width: number; height: number } | null = null;

  /** Interface language + translator for the current session. */
  private lang: UiLanguageCode;
  private t: Translator;

  /** Behaviour toggles from the settings page. Defaults match DEFAULT_PREFS. */
  private behaviour: SettingsSnapshot = {
    autoRead: true,
    autoCopy: true,
    snapMode: 'lines',
    rememberSelection: true,
    showMagnifier: true,
  };
  private snapMode: SnapMode = 'lines';
  /** True once the user cycled snapping with S in this session (overrides settings). */
  private snapTouched = false;

  private geometry: TextGeometry = { lines: [], blocks: [] };
  private snapX: number[] = [];
  private snapY: number[] = [];
  private guides: { v: number | null; h: number | null } = { v: null, h: null };

  private loupeImage: HTMLImageElement | null = null;
  private loupeImageStale = true;
  private prefetchPromise: Promise<void> | null = null;

  /** Full normalised preferences from the settings page. */
  private prefs: RecognitionPrefs = { ...DEFAULT_PREFS, preprocess: { ...DEFAULT_PREPROCESS } };
  /** Per-selection OCR language override chosen in the action bar (null = use settings). */
  private languageOverride: string | null = null;
  /** Pre-capture hint text under the selection size, computed from the crop. */
  private enhanceText: string | null = null;
  private enhanceToken = 0;

  /** Recent reads (newest first) and learned word corrections, cached from storage. */
  private historyEntries: HistoryEntry[] = [];
  private corrections: Record<string, string> = {};
  private translationTarget = '';

  /** True while the result card is pinned (stage is click-through, keys go to the page). */
  private pinned = false;
  /** Capture that produced the current result, kept so it can be re-read with other settings. */
  private lastCapture: LastCapture | null = null;
  /** True while a re-read from the result card is running. */
  private rereadFromCard = false;
  /** DOM references and edit state of the open result card. */
  private cardState: ResultCardState | null = null;

  /** First-run walkthrough flag (stored separately from settings). */
  private walkthroughSeen = true;
  /** True when a per-site rule hides the overlay on this hostname. */
  private siteDisabled = false;
  /** Page brightness sampled for the "follow the page" theme. */
  private pageTheme: 'light' | 'dark' | null = null;

  constructor() {
    const bundle = createTranslator('auto');
    this.lang = bundle.lang;
    this.t = bundle.t;
    chrome.runtime.onMessage.addListener((message: IncomingMessage) => this.handleIncoming(message));
  }

  // ---- lifecycle ----------------------------------------------------------

  /** Show the overlay and start a fresh selection. Safe to call repeatedly. */
  open(options: OpenOptions = {}): void {
    // Re-arming while a read is still running: stop the engine's job first so
    // the new capture is not turned away with "another capture is running".
    if (this.phase === 'busy') this.sendCancel();
    this.mount();
    const token = (this.sessionToken += 1);
    this.multi = Boolean(options.multi);
    this.snapTouched = false;
    this.languageOverride = null;
    this.pinned = false;
    this.lastCapture = null;
    this.rereadFromCard = false;
    this.walkthroughLayer?.remove();
    this.cheatsheetLayer?.remove();
    this.sheet = null;
    this.walkthroughLayer = null;
    this.cheatsheetLayer = null;
    this.siteDisabled = false;
    this.pageTheme = null;
    this.applyAppearance();
    this.resetSelection();
    this.setHostVisible(true);
    if (this.host) this.host.style.opacity = '';
    if (!this.listening) {
      window.addEventListener('keydown', this.onKeyDown, true);
      window.addEventListener('resize', this.onViewportChange);
      window.addEventListener('scroll', this.onViewportChange, true);
      this.listening = true;
    }
    (window as unknown as QuickOcrScope).__QUICKOCR_LOADED__ = true;
    this.refreshGeometry();
    this.updateChrome();

    if (options.capture) {
      void this.runCaptureMode(options.capture, token);
      return;
    }
    void this.prepareSession(token);
  }

  /** Load settings, grab the loupe source image, and restore the last selection on this page. */
  private async prepareSession(token: number): Promise<void> {
    // Started first so the overlay is only transparent for a couple of frames.
    // Pointer events still reach the stage while opacity is 0, so an immediate
    // drag during this window is not lost.
    void this.prefetchLoupeImage();
    const [prefs] = await Promise.all([this.fetchSettings(), this.loadStoredExtras()]);
    if (token !== this.sessionToken || !this.host) return;
    if (prefs) this.applyPrefs(prefs);
    // A per-site "never show the overlay" rule closes it right away.
    if (this.siteDisabled) {
      this.close();
      return;
    }
    const showWalkthrough = !this.walkthroughSeen;
    // Speak the prompt only now: the saved interface language is known, so the
    // first message is not shown in the browser language and then swapped.
    if (!showWalkthrough && this.phase === 'idle' && !this.rect && !this.drag) {
      this.say('info', this.t(this.multi ? 'overlay.toast.multiPrompt' : 'overlay.toast.dragPrompt'));
    }
    const finishWithWalkthrough = () => {
      if (showWalkthrough && token === this.sessionToken && this.host && this.phase !== 'busy' && !this.sheet) {
        this.showWalkthrough();
      }
    };
    if (this.multi || this.phase !== 'idle' || this.rect || this.drag) {
      finishWithWalkthrough();
      return;
    }
    if (this.behaviour.rememberSelection) {
      const saved = await this.loadRememberedRect();
      if (!saved || token !== this.sessionToken || !this.host) return;
      if (this.phase === 'idle' && !this.rect && !this.drag && !this.multi) {
        this.rect = saved;
        this.rectRestored = true;
        this.lastUsedSize = { width: saved.width, height: saved.height };
        this.phase = 'ready';
        this.keyboardDraft = false;
        this.render();
        this.showBar(true);
        this.updateChrome();
        void this.refreshEnhanceHint(saved);
        if (!showWalkthrough) this.say('info', this.t('overlay.toast.lastRestored'));
      }
    }
    finishWithWalkthrough();
  }

  /** Load read history, learned corrections and the last translation target from local storage. */
  private async loadStoredExtras(): Promise<void> {
    try {
      const stored = await chrome.storage.local.get([
        HISTORY_KEY,
        CORRECTIONS_KEY,
        TRANSLATION_TARGET_KEY,
        WALKTHROUGH_KEY,
      ]);
      this.walkthroughSeen = stored?.[WALKTHROUGH_KEY] === true;
      const history = stored?.[HISTORY_KEY];
      if (Array.isArray(history)) {
        this.historyEntries = history
          .filter(
            (item): item is HistoryEntry =>
              Boolean(item) &&
              typeof item.text === 'string' &&
              typeof item.timestamp === 'number' &&
              typeof item.confidence === 'number',
          )
          .slice(0, MAX_HISTORY);
      }
      const corrections = stored?.[CORRECTIONS_KEY];
      if (corrections && typeof corrections === 'object' && !Array.isArray(corrections)) {
        const clean: Record<string, string> = {};
        for (const [from, to] of Object.entries(corrections as Record<string, unknown>)) {
          if (typeof to === 'string' && from && to && from !== to) clean[from] = to;
        }
        this.corrections = clean;
      }
      const target = stored?.[TRANSLATION_TARGET_KEY];
      if (typeof target === 'string' && TRANSLATION_LANGUAGES.some((language) => language.code === target)) {
        this.translationTarget = target;
      } else if (!TRANSLATION_LANGUAGES.some((language) => language.code === this.translationTarget)) {
        this.translationTarget = this.lang === 'de' ? 'en' : 'de';
      }
    } catch {
      /* storage unavailable: history/corrections start empty */
    }
    this.updateHistoryChip();
    this.renderHistoryPanel();
  }

  private async runCaptureMode(mode: CaptureMode, token: number): Promise<void> {
    const prefs = await this.fetchSettings();
    if (token !== this.sessionToken || !this.host) return;
    if (prefs) this.applyPrefs(prefs);
    if (this.siteDisabled) {
      this.close();
      return;
    }
    if (mode === 'window') await this.readWindow();
    else await this.readPage();
  }

  private async fetchSettings(): Promise<Partial<RecognitionPrefs> | null> {
    try {
      const response = (await chrome.runtime.sendMessage({
        type: MSG.getSettings,
        target: TARGET.serviceWorker,
      })) as { ok?: boolean; result?: Partial<RecognitionPrefs> } | undefined;
      if (response?.ok && response.result) return response.result;
    } catch {
      /* the overlay still works with the defaults */
    }
    return null;
  }

  private applyPrefs(prefs: Partial<RecognitionPrefs>): void {
    this.prefs = normalizePrefs({ ...this.prefs, ...prefs });
    const bundle = createTranslator(this.prefs.uiLanguage);
    this.lang = bundle.lang;
    this.t = bundle.t;

    const snapMode = this.prefs.snapMode;
    // Per-site rules: "disabled" hides the overlay, "autoCopy"/"noAutoCopy" override the global setting.
    const rule = findSiteRule(location.hostname, this.prefs.siteRules);
    const site = siteBehaviour(rule, { autoCopy: this.prefs.autoCopy });
    this.siteDisabled = site.disabled;
    this.behaviour = {
      autoRead: this.prefs.autoRead,
      autoCopy: site.autoCopy,
      snapMode,
      rememberSelection: this.prefs.rememberSelection,
      showMagnifier: this.prefs.showMagnifier,
    };
    if (!this.snapTouched) {
      this.snapMode = snapMode;
      this.refreshSnapCandidates();
    }
    if (!this.behaviour.showMagnifier) this.hideLoupe();
    this.applyAppearance();
    this.populateLanguageSelect();
    this.updateChrome();
    if (this.result) this.applyCompactMode();
    if (this.rect || (this.multi && this.areas.length)) this.render();
    if (this.rect) void this.refreshEnhanceHint(this.rect);
  }

  // ---- appearance: theme, accent colour, compact result card ------------------------------

  private detectPageThemeFromCss(): 'light' | 'dark' {
    try {
      for (const element of [document.body, document.documentElement]) {
        if (!element) continue;
        const background = getComputedStyle(element).backgroundColor;
        const match = /rgba?\(([^)]+)\)/.exec(background);
        if (!match) continue;
        const parts = match[1]
          .split(/[,\s/]+/)
          .filter(Boolean)
          .map(Number);
        if (parts.length < 3) continue;
        const alpha = parts.length >= 4 ? parts[3] : 1;
        if (alpha <= 0.5) continue;
        const luma = 0.299 * parts[0] + 0.587 * parts[1] + 0.114 * parts[2];
        return luma < 118 ? 'dark' : 'light';
      }
    } catch {
      /* ignore */
    }
    // Transparent page background: the browser canvas is white.
    return 'light';
  }

  /** Average brightness of the clean page screenshot (for "follow the page"). */
  private sampleThemeFromImage(): 'light' | 'dark' | null {
    const img = this.loupeImage;
    if (!img) return null;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 16;
      canvas.height = 16;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0, 16, 16);
      const data = ctx.getImageData(0, 0, 16, 16).data;
      let sum = 0;
      for (let i = 0; i < data.length; i += 4) {
        sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      }
      return sum / Math.max(1, data.length / 4) / 255 < 0.42 ? 'dark' : 'light';
    } catch {
      return null;
    }
  }

  /** Apply theme attribute, accent CSS variables and compact-card state to the host/card. */
  private applyAppearance(): void {
    if (!this.host) return;
    const pref = this.prefs.overlayTheme;
    const theme: 'light' | 'dark' =
      pref === 'light' || pref === 'dark' ? pref : (this.pageTheme ?? this.detectPageThemeFromCss());
    this.host.dataset.qoTheme = theme;
    const accent = accentOption(this.prefs.accentColor);
    this.host.style.setProperty('--qo-accent', accent.color);
    this.host.style.setProperty('--qo-accent-strong', accent.strong);
    this.host.style.setProperty('--qo-accent-soft', `color-mix(in srgb, ${accent.color} 62%, white)`);
    this.host.style.setProperty('--qo-accent-ring', `color-mix(in srgb, ${accent.color} 22%, transparent)`);
    if (this.result) this.applyCompactMode();
  }

  private isCompactCard(): boolean {
    const mode = this.prefs.compactCard;
    if (mode === 'always') return true;
    if (mode === 'off') return false;
    const vp = this.viewport();
    return vp.width < 760 || vp.height < 620;
  }

  private applyCompactMode(): void {
    const target = this.result;
    if (!target) return;
    target.classList.toggle('compact', this.isCompactCard());
  }

  // ---- overlay sheets: first-run walkthrough + shortcut cheat sheet -----------------------

  private ensureWalkthroughLayer(): HTMLElement {
    if (this.walkthroughLayer) this.walkthroughLayer.remove();
    const layer = el('div', 'sheet-layer walkthrough-layer');
    const card = el('div', 'sheet-card walkthrough-card');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-label', this.t('walkthrough.aria'));
    card.setAttribute('data-quickocr', 'walkthrough');
    const head = el('div', 'sheet-head');
    const heading = el('div', 'sheet-heading');
    heading.appendChild(el('h2', 'sheet-title', this.t('walkthrough.title')));
    heading.appendChild(el('p', 'sheet-subtitle', this.t('walkthrough.subtitle')));
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'sheet-close';
    closeBtn.textContent = '✕';
    closeBtn.title = this.t('walkthrough.closeTitle');
    closeBtn.setAttribute('aria-label', this.t('walkthrough.closeTitle'));
    closeBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.dismissWalkthrough();
    });
    head.appendChild(heading);
    head.appendChild(closeBtn);
    const steps = el('ol', 'walkthrough-steps');
    for (const n of [1, 2, 3] as const) {
      const item = el('li', 'walkthrough-step');
      item.dataset.step = String(n);
      item.appendChild(el('span', 'step-num', String(n)));
      const copy = el('div', 'step-copy');
      copy.appendChild(el('b', '', this.t(`walkthrough.step${n}.title` as MessageKey)));
      copy.appendChild(el('span', '', this.t(`walkthrough.step${n}.desc` as MessageKey)));
      item.appendChild(copy);
      steps.appendChild(item);
    }
    const actions = el('div', 'sheet-actions');
    const startBtn = this.button(this.t('walkthrough.start'), 'btn btn-primary', () => this.dismissWalkthrough());
    startBtn.dataset.action = 'walkthrough-start';
    actions.appendChild(startBtn);
    card.appendChild(head);
    card.appendChild(steps);
    card.appendChild(actions);
    layer.appendChild(card);
    layer.addEventListener('pointerdown', (event) => {
      if (event.target === layer) this.dismissWalkthrough();
    });
    layer.hidden = true;
    this.shadow?.appendChild(layer);
    this.walkthroughLayer = layer;
    return layer;
  }

  private showWalkthrough(): void {
    if (!this.shadow || this.sheet) return;
    const layer = this.ensureWalkthroughLayer();
    layer.hidden = false;
    this.sheet = 'walkthrough';
    this.shadow.appendChild(layer); // paint above result card / history
    this.hideLoupe();
    layer.querySelector<HTMLButtonElement>('[data-action="walkthrough-start"]')?.focus();
  }

  private dismissWalkthrough(): void {
    if (this.sheet !== 'walkthrough') return;
    if (this.walkthroughLayer) this.walkthroughLayer.hidden = true;
    this.sheet = null;
    this.walkthroughSeen = true;
    void chrome.storage.local.set({ [WALKTHROUGH_KEY]: true }).catch(() => undefined);
    this.say('info', this.t(this.multi ? 'overlay.toast.multiPrompt' : 'overlay.toast.dragPrompt'));
  }

  private ensureCheatsheetLayer(): HTMLElement {
    if (this.cheatsheetLayer) this.cheatsheetLayer.remove();
    const layer = el('div', 'sheet-layer cheatsheet-layer');
    const card = el('div', 'sheet-card cheatsheet-card');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-label', this.t('cheatsheet.aria'));
    card.setAttribute('data-quickocr', 'cheatsheet');
    const head = el('div', 'sheet-head');
    const heading = el('div', 'sheet-heading');
    heading.appendChild(el('h2', 'sheet-title', this.t('cheatsheet.title')));
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'sheet-close';
    closeBtn.textContent = '✕';
    closeBtn.title = this.t('cheatsheet.closeTitle');
    closeBtn.setAttribute('aria-label', this.t('cheatsheet.closeTitle'));
    closeBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.toggleCheatsheet(false);
    });
    head.appendChild(heading);
    head.appendChild(closeBtn);
    const list = el('div', 'cheatsheet-list');
    const ctrl = this.t('key.ctrl');
    const rows: Array<{ keys: string[][]; label: MessageKey }> = [
      { keys: [['Alt', 'Shift', 'O']], label: 'cheatsheet.start' },
      { keys: [['Alt', 'Shift', 'W']], label: 'cheatsheet.window' },
      { keys: [['Alt', 'Shift', 'P']], label: 'cheatsheet.page' },
      { keys: [['Alt', 'Shift', 'M']], label: 'cheatsheet.areas' },
      { keys: [['Enter']], label: 'cheatsheet.read' },
      { keys: [[ctrl, 'Enter']], label: 'cheatsheet.copyClose' },
      { keys: [['Esc']], label: 'cheatsheet.cancel' },
      { keys: [['← ↑ ↓ →']], label: 'cheatsheet.move' },
      { keys: [[`${ctrl}+← ↑ ↓ →`]], label: 'cheatsheet.resize' },
      { keys: [['M']], label: 'cheatsheet.multi' },
      { keys: [['S']], label: 'cheatsheet.snap' },
      { keys: [['Alt']], label: 'cheatsheet.bypass' },
      { keys: [[ctrl, 'Z'], [ctrl, 'Shift', 'Z']], label: 'cheatsheet.undo' },
      { keys: [['?']], label: 'cheatsheet.show' },
    ];
    for (const row of rows) {
      const line = el('div', 'cheat-row');
      const keys = el('div', 'cheat-keys');
      row.keys.forEach((chord, index) => {
        if (index > 0) keys.appendChild(el('span', 'cheat-sep', '/'));
        chord.forEach((key, position) => {
          if (position > 0) keys.appendChild(el('span', 'cheat-sep', '+'));
          const kbd = document.createElement('kbd');
          kbd.textContent = key;
          keys.appendChild(kbd);
        });
      });
      line.appendChild(keys);
      line.appendChild(el('span', 'cheat-label', this.t(row.label)));
      list.appendChild(line);
    }
    card.appendChild(head);
    card.appendChild(list);
    card.appendChild(el('p', 'cheatsheet-note', this.t('cheatsheet.note')));
    layer.appendChild(card);
    layer.addEventListener('pointerdown', (event) => {
      if (event.target === layer) this.toggleCheatsheet(false);
    });
    layer.hidden = true;
    this.shadow?.appendChild(layer);
    this.cheatsheetLayer = layer;
    return layer;
  }

  private toggleCheatsheet(force?: boolean): void {
    if (!this.shadow) return;
    const open = force ?? this.sheet !== 'cheatsheet';
    if (!open) {
      if (this.sheet === 'cheatsheet') this.sheet = null;
      if (this.cheatsheetLayer) this.cheatsheetLayer.hidden = true;
      return;
    }
    if (this.sheet === 'walkthrough') return;
    const layer = this.ensureCheatsheetLayer();
    layer.hidden = false;
    this.sheet = 'cheatsheet';
    this.shadow.appendChild(layer);
    this.hideLoupe();
  }

  /** Close whichever overlay sheet (walkthrough / cheat sheet) is open. */
  private closeSheet(): boolean {
    if (!this.sheet) return false;
    if (this.sheet === 'walkthrough') this.dismissWalkthrough();
    else this.toggleCheatsheet(false);
    return true;
  }

  /** Remove the overlay from the page. The instance is kept for the next open(). */
  close(): void {
    // Closing during a capture must also stop the engine, not just hide the UI.
    if (this.phase === 'busy') this.sendCancel();
    if (this.cardState) this.clearLearnTimer(this.cardState);
    this.jobId += 1;
    this.requestId = null;
    this.activeArea = null;
    this.clearToastTimer();
    if (this.listening) {
      window.removeEventListener('keydown', this.onKeyDown, true);
      window.removeEventListener('resize', this.onViewportChange);
      window.removeEventListener('scroll', this.onViewportChange, true);
      this.listening = false;
    }
    this.host?.remove();
    this.host = null;
    this.shadow = null;
    this.result = null;
    this.phase = 'idle';
    this.rect = null;
    this.areas = [];
    this.multi = false;
    this.drag = null;
    this.keyboardDraft = false;
    this.rectRestored = false;
    this.guides = { v: null, h: null };
    this.loupeImage = null;
    this.loupeImageStale = true;
    this.geometry = { lines: [], blocks: [] };
    this.snapX = [];
    this.snapY = [];
    this.pinned = false;
    this.cardState = null;
    this.lastCapture = null;
    this.rereadFromCard = false;
    this.languageOverride = null;
    this.sheet = null;
    this.walkthroughLayer = null;
    this.cheatsheetLayer = null;
    this.siteDisabled = false;
    this.pageTheme = null;
    this.clearEnhanceHint();
    (window as unknown as QuickOcrScope).__QUICKOCR_LOADED__ = false;
  }

  private mount(): void {
    if (this.host && this.host.isConnected) return;
    // Never keep two overlays in one page: replace anything left behind.
    document.getElementById(HOST_ID)?.remove();

    const host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute('data-quickocr', 'host');
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = STYLE;
    shadow.appendChild(style);
    shadow.appendChild(this.buildChrome());
    (document.documentElement ?? document.body).appendChild(host);

    this.host = host;
    this.shadow = shadow;
  }

  private buildChrome(): DocumentFragment {
    const frag = document.createDocumentFragment();

    // Selection layer: the only part that receives pointer input while selecting.
    this.stage = el('div', 'stage');
    this.stage.setAttribute('data-role', 'stage');
    this.stage.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    this.stage.addEventListener('pointermove', (e) => this.onPointerMove(e));
    this.stage.addEventListener('pointerup', (e) => this.onPointerUp(e));
    this.stage.addEventListener('pointercancel', () => this.endDrag());
    this.stage.addEventListener('pointerleave', () => {
      if (!this.drag) this.hideLoupe();
    });
    this.stage.addEventListener('contextmenu', (e) => e.preventDefault());

    // Backdrop with holes for every multi-area region.
    this.dimSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.dimSvg.setAttribute('class', 'dim');
    this.dimSvg.setAttribute('aria-hidden', 'true');
    this.dimPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    this.dimPath.setAttribute('fill-rule', 'evenodd');
    this.dimPath.setAttribute('fill', 'rgba(15, 23, 42, 0.42)');
    this.dimSvg.appendChild(this.dimPath);
    this.stage.appendChild(this.dimSvg);

    this.areaLayer = el('div', 'area-layer');
    this.stage.appendChild(this.areaLayer);

    this.box = el('div', 'box');
    for (const h of HANDLES) {
      const handle = el('div', 'handle');
      handle.dataset.h = h;
      this.box.appendChild(handle);
    }
    this.guideV = el('div', 'snap-guide v');
    this.guideH = el('div', 'snap-guide h');
    this.sizeLabel = el('div', 'size');
    this.sizeDims = el('div', 'size-dims');
    this.enhanceLine = el('div', 'size-enhance');
    this.enhanceLine.hidden = true;
    this.sizeLabel.appendChild(this.sizeDims);
    this.sizeLabel.appendChild(this.enhanceLine);
    this.stage.appendChild(this.box);
    this.stage.appendChild(this.guideV);
    this.stage.appendChild(this.guideH);
    this.stage.appendChild(this.sizeLabel);
    frag.appendChild(this.stage);

    // Action bar that floats under the selection.
    this.bar = el('div', 'glass bar');
    this.bar.setAttribute('role', 'toolbar');
    this.bar.setAttribute('aria-label', this.t('overlay.bar.aria'));
    this.readBtn = this.button('', 'btn btn-primary', () => this.primaryAction());
    this.multiBtn = this.button('', 'btn btn-glass', () => this.toggleMultiMode());
    this.snapBtn = this.button('', 'btn btn-glass', () => this.cycleSnapMode());
    this.langSelect = document.createElement('select');
    this.langSelect.className = 'lang-select';
    this.langSelect.addEventListener('click', (event) => event.stopPropagation());
    this.langSelect.addEventListener('change', () => this.onLanguageOverrideChange());
    this.redoBtn = this.button('', 'btn btn-glass', () => this.resetSelection());
    this.closeBtn = this.button('✕', 'icon-btn', () => this.close());
    this.bar.appendChild(this.readBtn);
    this.bar.appendChild(this.multiBtn);
    this.bar.appendChild(this.snapBtn);
    this.bar.appendChild(this.redoBtn);
    this.bar.appendChild(this.closeBtn);
    frag.appendChild(this.bar);
    // Per-selection OCR language override: always visible while the overlay is open.
    frag.appendChild(this.langSelect);

    // Keyboard / gesture hints when idle. Text is set by renderHint().
    this.hint = el('div', 'glass hint');
    frag.appendChild(this.hint);

    // Progress pill while capturing / recognising.
    this.progress = el('div', 'glass progress');
    this.progress.setAttribute('role', 'status');
    this.progress.setAttribute('aria-live', 'polite');
    const row = el('div', 'progress-row');
    this.progressLabel = el('div', 'progress-label');
    this.progressPct = el('div', 'progress-pct');
    this.cancelBtn = this.button('', 'btn btn-glass', () => this.cancelJob());
    row.appendChild(this.progressLabel);
    row.appendChild(this.progressPct);
    row.appendChild(this.cancelBtn);
    const track = el('div', 'track');
    this.progressFill = el('div', 'fill');
    track.appendChild(this.progressFill);
    this.progress.appendChild(row);
    this.progress.appendChild(track);
    frag.appendChild(this.progress);

    // Transient messages.
    this.toast = el('div', 'glass toast');
    this.toast.setAttribute('role', 'status');
    this.toast.setAttribute('aria-live', 'polite');
    frag.appendChild(this.toast);

    // Magnifier loupe (drawn from the prefetched screenshot, follows the cursor).
    this.loupe = el('div', 'loupe');
    this.loupe.setAttribute('aria-hidden', 'true');
    this.loupeCanvas = document.createElement('canvas');
    this.loupeMeta = el('div', 'loupe-meta');
    this.loupe.appendChild(this.loupeCanvas);
    this.loupe.appendChild(this.loupeMeta);
    frag.appendChild(this.loupe);

    // Top-right status cluster: offline indicator + always-available close button.
    // The close button lets the user back out at any step (idle shadow, selection,
    // recognition, result card) with one click.
    const topRight = el('div', 'top-right');

    // Offline status chip: always tells the user where processing happens.
    this.offlineChip = el('div', 'offline-chip');
    this.offlineChip.setAttribute('role', 'status');
    this.offlineChip.appendChild(el('span', 'offline-dot'));
    this.offlineChip.appendChild(document.createTextNode(this.t('offline.chip')));
    this.offlineChip.title = this.t('offline.title');
    topRight.appendChild(this.offlineChip);

    this.closeChip = document.createElement('button');
    this.closeChip.type = 'button';
    this.closeChip.className = 'close-chip';
    this.closeChip.dataset.action = 'close-overlay';
    this.closeChip.appendChild(el('span', 'close-chip-x', '✕'));
    this.closeChip.appendChild(el('span', 'close-chip-label', this.t('overlay.btn.closeOverlay')));
    this.closeChip.title = this.t('overlay.btn.closeOverlayTitle');
    this.closeChip.setAttribute('aria-label', this.t('overlay.btn.closeOverlayTitle'));
    this.closeChip.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.close();
    });
    topRight.appendChild(this.closeChip);
    frag.appendChild(topRight);

    // History chip + panel (siblings of the stage so they stay clickable while
    // the stage is busy or pinned).
    this.historyChip = document.createElement('button');
    this.historyChip.type = 'button';
    this.historyChip.className = 'history-chip';
    this.historyChip.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.toggleHistory();
    });
    frag.appendChild(this.historyChip);

    this.historyPanel = el('div', 'history-panel');
    this.historyPanel.setAttribute('role', 'dialog');
    const histHead = el('div', 'history-head');
    this.historyTitle = el('div', 'history-title');
    this.historyClearBtn = this.button('', 'btn btn-soft btn-tool', () => void this.clearHistory());
    const histClose = this.button('✕', 'icon-btn', () => this.toggleHistory(false));
    histHead.appendChild(this.historyTitle);
    histHead.appendChild(this.historyClearBtn);
    histHead.appendChild(histClose);
    this.historyList = el('div', 'history-list');
    this.historyPanel.appendChild(histHead);
    this.historyPanel.appendChild(this.historyList);
    frag.appendChild(this.historyPanel);

    return frag;
  }

  // ---- state ----------------------------------------------------------------

  private setHostVisible(visible: boolean): void {
    if (this.host) this.host.style.display = visible ? '' : 'none';
  }

  private renderHint(): void {
    if (!this.hint) return;
    let key: MessageKey | null = null;
    if (this.phase === 'idle') {
      key = this.multi
        ? 'overlay.hint.multiIdle'
        : this.behaviour.autoRead
          ? 'overlay.hint.autoRead'
          : 'overlay.hint.manual';
    } else if (this.phase === 'ready') {
      if (this.multi) {
        if (this.keyboardDraft && this.rect) key = 'overlay.hint.keyboardMulti';
      } else if (this.keyboardDraft && this.rect) {
        key = 'overlay.hint.keyboard';
      }
    }
    if (key) this.hint.innerHTML = this.t(key);
    this.hint.classList.toggle('visible', key !== null);
  }

  private relabelBar(): void {
    if (!this.readBtn) return;
    const hasDraft = Boolean(this.rect);
    const areaCount = this.areas.length;
    if (this.multi) {
      if (hasDraft) {
        this.readBtn.style.display = '';
        this.readBtn.textContent = this.t('overlay.btn.addArea');
        this.setBtnTitle(this.readBtn, this.t('overlay.btn.addAreaTitle'));
      } else if (areaCount > 0) {
        this.readBtn.style.display = '';
        this.readBtn.textContent = this.t('overlay.btn.readAreas', { count: areaCount });
        this.setBtnTitle(this.readBtn, this.t('overlay.btn.readAreasTitle'));
      } else {
        this.readBtn.style.display = 'none';
      }
      this.multiBtn.textContent = this.t('overlay.btn.single');
      this.setBtnTitle(this.multiBtn, this.t('overlay.btn.singleTitle'));
      this.redoBtn.textContent = this.t('overlay.btn.clear');
      this.setBtnTitle(this.redoBtn, this.t('overlay.btn.clearTitle'));
      this.redoBtn.style.display = areaCount > 0 || hasDraft ? '' : 'none';
    } else {
      this.readBtn.style.display = hasDraft ? '' : 'none';
      this.readBtn.textContent = this.t('overlay.btn.read');
      this.setBtnTitle(this.readBtn, this.t('overlay.btn.readTitle'));
      this.multiBtn.textContent = this.t('overlay.btn.multi');
      this.setBtnTitle(this.multiBtn, this.t('overlay.btn.multiTitle'));
      this.redoBtn.textContent = this.t('overlay.btn.redo');
      this.setBtnTitle(this.redoBtn, this.t('overlay.btn.redoTitle'));
      this.redoBtn.style.display = '';
    }
    this.snapBtn.textContent = this.t(`overlay.snap.${this.snapMode}` as MessageKey);
    this.setBtnTitle(this.snapBtn, this.t('overlay.snap.title'));
    this.setBtnTitle(this.closeBtn, this.t('overlay.btn.closeTitle'));
    if (this.bar.classList.contains('visible')) this.positionBar();
  }

  private setBtnTitle(button: HTMLButtonElement, title: string): void {
    button.title = title;
    button.setAttribute('aria-label', title);
  }

  /** Re-label every persistent piece of overlay chrome (after a language or mode change). */
  private updateChrome(): void {
    if (!this.hint || !this.bar) return;
    this.renderHint();
    this.relabelBar();
    this.bar.setAttribute('aria-label', this.t('overlay.bar.aria'));
    this.cancelBtn.textContent = this.t('common.cancel');
    this.cancelBtn.title = this.t('overlay.btn.cancelTitle');
    this.cancelBtn.setAttribute('aria-label', this.t('overlay.btn.cancelTitle'));
    this.populateLanguageSelect();
    if (this.bar.classList.contains('visible')) this.positionBar();
    if (this.closeChip) {
      const label = this.closeChip.querySelector('.close-chip-label');
      if (label) label.textContent = this.t('overlay.btn.closeOverlay');
      this.closeChip.title = this.t('overlay.btn.closeOverlayTitle');
      this.closeChip.setAttribute('aria-label', this.t('overlay.btn.closeOverlayTitle'));
    }
    if (this.offlineChip) {
      this.offlineChip.textContent = '';
      this.offlineChip.appendChild(el('span', 'offline-dot'));
      this.offlineChip.appendChild(document.createTextNode(this.t('offline.chip')));
      this.offlineChip.title = this.t('offline.title');
    }
    if (this.historyTitle) {
      this.historyTitle.textContent = this.t('history.title');
      this.historyClearBtn.textContent = this.t('history.clear');
      this.historyPanel.setAttribute('aria-label', this.t('history.panelAria'));
      this.updateHistoryChip();
      this.historyChip.hidden = !this.prefs.historyEnabled;
      if (!this.prefs.historyEnabled && this.historyPanel.classList.contains('visible')) this.toggleHistory(false);
    }
  }

  /** (Re)fill the per-selection language selector with localised OCR language names. */
  private populateLanguageSelect(): void {
    if (!this.langSelect) return;
    const selected = this.languageOverride ?? this.prefs.language;
    this.langSelect.textContent = '';
    const codes = OCR_LANGUAGES.map((language) => language.code);
    if (selected && !codes.includes(selected)) codes.unshift(selected);
    for (const code of codes) {
      const option = document.createElement('option');
      option.value = code;
      option.textContent = ocrLanguageName(code, this.lang);
      option.lang = this.lang;
      this.langSelect.appendChild(option);
    }
    this.langSelect.value = selected;
    this.langSelect.classList.toggle(
      'overridden',
      this.languageOverride !== null && this.languageOverride !== this.prefs.language,
    );
    const aria = this.t('overlay.langAria');
    this.langSelect.setAttribute('aria-label', aria);
    this.langSelect.title = aria;
  }

  private onLanguageOverrideChange(): void {
    const value = this.langSelect.value;
    const name = ocrLanguageName(value, this.lang);
    if (value === this.prefs.language) {
      this.languageOverride = null;
      this.say('info', this.t('overlay.langDefault', { language: name }));
    } else {
      this.languageOverride = value;
      this.say('info', this.t('overlay.langSet', { language: name }));
    }
    this.langSelect.classList.toggle('overridden', this.languageOverride !== null);
    this.populateLanguageSelect();
  }

  /** Tell the service worker to stop the engine's current job. Fire and forget. */
  private sendCancel(): void {
    const requestId = this.requestId;
    void chrome.runtime
      .sendMessage({ type: MSG.cancel, target: TARGET.serviceWorker, requestId })
      .catch(() => undefined);
  }

  /** Back to "select something": drops any selection, areas, result or running job. */
  private resetSelection(): void {
    this.jobId += 1;
    this.requestId = null;
    this.activeArea = null;
    this.phase = 'idle';
    this.rect = null;
    this.areas = [];
    this.drag = null;
    this.keyboardDraft = false;
    this.rectRestored = false;
    this.guides = { v: null, h: null };
    this.result?.remove();
    this.result = null;
    this.cardState = null;
    this.pinned = false;
    this.rereadFromCard = false;
    this.clearEnhanceHint();
    this.stage.classList.remove('is-busy', 'is-result', 'pinned', 'dragging');
    this.stage.style.cursor = 'crosshair';
    this.showProgress(false);
    this.hideLoupe();
    this.render();
    this.showBar(false);
    this.updateChrome();
  }

  private render(): void {
    const vp = this.viewport();
    this.stage.classList.toggle('multi', this.multi);

    if (this.multi) {
      this.dimSvg.style.display = 'block';
      this.renderAreas();
      this.updateDim(vp);
    } else {
      this.dimSvg.style.display = 'none';
      if (this.areaLayer.childElementCount) this.areaLayer.textContent = '';
    }

    const rect = this.rect;
    if (!rect) {
      this.box.classList.remove('visible');
      this.sizeLabel.classList.remove('visible');
      this.stage.classList.toggle('has-selection', this.multi ? this.areas.length > 0 : false);
      this.renderGuides();
      this.positionBar();
      return;
    }
    this.stage.classList.add('has-selection');
    this.box.classList.add('visible');
    this.box.style.left = `${rect.x}px`;
    this.box.style.top = `${rect.y}px`;
    this.box.style.width = `${rect.width}px`;
    this.box.style.height = `${rect.height}px`;
    this.sizeDims.textContent = `${Math.round(rect.width)} × ${Math.round(rect.height)}`;
    this.enhanceLine.textContent = this.enhanceText ?? '';
    this.enhanceLine.hidden = !this.enhanceText;
    this.sizeLabel.classList.add('visible');
    // Keep the size label (and enhancement hint) on screen near the top edge.
    const labelHeight = this.enhanceText ? 46 : 22;
    const labelWidth = this.enhanceText ? 340 : 120;
    const above = rect.y - labelHeight - 8 >= 4;
    this.sizeLabel.style.left = `${clamp(rect.x, 0, Math.max(0, vp.width - labelWidth))}px`;
    this.sizeLabel.style.top = above ? `${rect.y - labelHeight - 6}px` : `${rect.y + rect.height + 6}px`;
    this.renderGuides();
    this.positionBar();
  }

  private renderGuides(): void {
    this.guideV.style.display = this.guides.v === null ? 'none' : 'block';
    if (this.guides.v !== null) this.guideV.style.left = `${this.guides.v}px`;
    this.guideH.style.display = this.guides.h === null ? 'none' : 'block';
    if (this.guides.h !== null) this.guideH.style.top = `${this.guides.h}px`;
  }

  private renderAreas(): void {
    this.areaLayer.textContent = '';
    this.areas.forEach((r, index) => {
      const area = el('div', 'marea');
      area.style.left = `${r.x}px`;
      area.style.top = `${r.y}px`;
      area.style.width = `${r.width}px`;
      area.style.height = `${r.height}px`;
      if (r.y < 24) area.classList.add('edge-top');
      const badge = el('span', 'marea-badge', String(index + 1));
      badge.setAttribute('aria-hidden', 'true');
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'marea-remove';
      remove.dataset.removeArea = String(index);
      remove.textContent = '×';
      const title = this.t('overlay.btn.removeAreaTitle', { index: index + 1 });
      remove.title = title;
      remove.setAttribute('aria-label', title);
      area.appendChild(badge);
      area.appendChild(remove);
      this.areaLayer.appendChild(area);
    });
  }

  private updateDim(vp: { width: number; height: number }): void {
    this.dimSvg.setAttribute('viewBox', `0 0 ${vp.width} ${vp.height}`);
    const parts = [`M0 0 H${vp.width} V${vp.height} H0 Z`];
    const rects = [...this.areas];
    if (this.rect && this.rect.width >= 1 && this.rect.height >= 1) rects.push(this.rect);
    for (const r of rects) {
      parts.push(`M${r.x} ${r.y} H${r.x + r.width} V${r.y + r.height} H${r.x} Z`);
    }
    this.dimPath.setAttribute('d', parts.join(' '));
  }

  private positionBar(): void {
    if (!this.bar || !this.bar.classList.contains('visible')) return;
    const anchor = this.rect ?? (this.areas.length ? this.areas[this.areas.length - 1] : null);
    if (!anchor) return;
    const { x, y, width, height } = anchor;
    const vp = this.viewport();
    const barWidth = this.bar.offsetWidth || 260;
    const barHeight = this.bar.offsetHeight || 44;
    const left = clamp(x + width - barWidth, 8, Math.max(8, vp.width - barWidth - 8));
    const below = y + height + 10 + barHeight <= vp.height - 8;
    const top = below ? y + height + 10 : Math.max(8, y - barHeight - 10);
    this.bar.style.left = `${left}px`;
    this.bar.style.top = `${top}px`;
  }

  private showBar(visible: boolean): void {
    this.bar.classList.toggle('visible', visible);
    if (visible) {
      this.relabelBar();
      this.positionBar();
    }
  }

  private showProgress(visible: boolean): void {
    this.progress.classList.toggle('visible', visible);
  }

  private setProgress(label: string, fraction: number): void {
    const pct = Math.round(clamp(fraction, 0, 1) * 100);
    this.progressLabel.textContent = label;
    this.progressPct.textContent = `${pct}%`;
    this.progressFill.style.width = `${pct}%`;
    this.showProgress(true);
  }

  // ---- text snapping -----------------------------------------------------------

  private refreshGeometry(): void {
    try {
      this.geometry = collectTextGeometry(this.viewport());
    } catch {
      this.geometry = { lines: [], blocks: [] };
    }
    this.refreshSnapCandidates();
  }

  private refreshSnapCandidates(): void {
    const candidates = buildSnapCandidates(this.geometry, this.snapMode);
    this.snapX = candidates.x;
    this.snapY = candidates.y;
  }

  private snapPointToText(x: number, y: number, disabled: boolean): { x: number; y: number; v: boolean; h: boolean } {
    if (disabled || this.snapMode === 'off' || (!this.snapX.length && !this.snapY.length)) {
      return { x, y, v: false, h: false };
    }
    const nx = nearestEdge(x, this.snapX, SNAP_TOLERANCE);
    const ny = nearestEdge(y, this.snapY, SNAP_TOLERANCE);
    return { x: nx.value, y: ny.value, v: nx.snapped, h: ny.snapped };
  }

  private snapMovedRect(
    x: number,
    y: number,
    width: number,
    height: number,
    vp: { width: number; height: number },
    disabled: boolean,
  ): { rect: Rect; v: number | null; h: number | null } {
    let gv: number | null = null;
    let gh: number | null = null;
    if (!disabled && this.snapMode !== 'off') {
      const maxX = Math.max(0, vp.width - width);
      const left = nearestEdge(x, this.snapX, SNAP_TOLERANCE);
      const right = nearestEdge(x + width, this.snapX, SNAP_TOLERANCE);
      if (left.snapped && (!right.snapped || Math.abs(left.value - x) <= Math.abs(right.value - (x + width)))) {
        const moved = clamp(left.value, 0, maxX);
        if (Math.abs(moved - left.value) < 0.01) {
          x = moved;
          gv = left.value;
        }
      } else if (right.snapped) {
        const moved = clamp(right.value - width, 0, maxX);
        if (Math.abs(moved + width - right.value) < 0.01) {
          x = moved;
          gv = right.value;
        }
      }
      const maxY = Math.max(0, vp.height - height);
      const top = nearestEdge(y, this.snapY, SNAP_TOLERANCE);
      const bottom = nearestEdge(y + height, this.snapY, SNAP_TOLERANCE);
      if (top.snapped && (!bottom.snapped || Math.abs(top.value - y) <= Math.abs(bottom.value - (y + height)))) {
        const moved = clamp(top.value, 0, maxY);
        if (Math.abs(moved - top.value) < 0.01) {
          y = moved;
          gh = top.value;
        }
      } else if (bottom.snapped) {
        const moved = clamp(bottom.value - height, 0, maxY);
        if (Math.abs(moved + height - bottom.value) < 0.01) {
          y = moved;
          gh = bottom.value;
        }
      }
    }
    return { rect: { x, y, width, height }, v: gv, h: gh };
  }

  private snapResizedRect(
    handle: Handle,
    origin: Rect,
    dx: number,
    dy: number,
    vp: { width: number; height: number },
    disabled: boolean,
  ): { rect: Rect; v: number | null; h: number | null } {
    const raw = resizeFrom(handle, origin, dx, dy, vp);
    if (disabled || this.snapMode === 'off') return { rect: raw, v: null, h: null };
    let left = raw.x;
    let right = raw.x + raw.width;
    let top = raw.y;
    let bottom = raw.y + raw.height;
    let gv: number | null = null;
    let gh: number | null = null;
    if (handle.includes('w')) {
      const s = nearestEdge(left, this.snapX, SNAP_TOLERANCE);
      if (s.snapped && s.value >= 0 && s.value <= right - MIN_SELECTION) {
        left = s.value;
        gv = s.value;
      }
    }
    if (handle.includes('e')) {
      const s = nearestEdge(right, this.snapX, SNAP_TOLERANCE);
      if (s.snapped && s.value >= left + MIN_SELECTION && s.value <= vp.width) {
        right = s.value;
        gv = s.value;
      }
    }
    if (handle.includes('n')) {
      const s = nearestEdge(top, this.snapY, SNAP_TOLERANCE);
      if (s.snapped && s.value >= 0 && s.value <= bottom - MIN_SELECTION) {
        top = s.value;
        gh = s.value;
      }
    }
    if (handle.includes('s')) {
      const s = nearestEdge(bottom, this.snapY, SNAP_TOLERANCE);
      if (s.snapped && s.value >= top + MIN_SELECTION && s.value <= vp.height) {
        bottom = s.value;
        gh = s.value;
      }
    }
    return { rect: { x: left, y: top, width: right - left, height: bottom - top }, v: gv, h: gh };
  }

  // ---- magnifier loupe -----------------------------------------------------------

  /**
   * Capture the clean page (overlay transparent) so the loupe can draw zoomed
   * pixels later without asking for a screenshot mid-drag. Keeps the overlay
   * hit-testable throughout, so it cannot swallow an in-progress selection.
   */
  private prefetchLoupeImage(): Promise<void> {
    if (this.prefetchPromise) return this.prefetchPromise;
    if (!this.host || this.phase === 'busy' || !this.behaviour.showMagnifier) return Promise.resolve();
    const host = this.host;
    const run = (async () => {
      try {
        host.style.opacity = '0';
        await nextPaint();
        await nextPaint();
        if (!this.host) return;
        const dataUrl = await this.captureWithRetry();
        const img = await loadImage(dataUrl);
        this.loupeImage = img;
        this.loupeImageStale = false;
        // "Follow the page": sample the clean screenshot so pages whose dark
        // background comes from an image/gradient are themed correctly too.
        if (this.prefs.overlayTheme === 'page') {
          const sampled = this.sampleThemeFromImage();
          if (sampled && sampled !== this.pageTheme) {
            this.pageTheme = sampled;
            this.applyAppearance();
          }
        }
        // A restored or quickly drawn selection may have been waiting for pixels.
        if (this.rect && this.phase !== 'busy') void this.refreshEnhanceHint({ ...this.rect });
      } catch {
        /* no loupe on this page; selection still works */
      } finally {
        if (this.host) this.host.style.opacity = '';
        this.prefetchPromise = null;
      }
    })();
    this.prefetchPromise = run;
    return run;
  }

  /** Keep the loupe in sync with a screenshot that was just taken for OCR. */
  private adoptLoupeImage(dataUrl: string): void {
    void loadImage(dataUrl)
      .then((img) => {
        if (!this.host) return;
        this.loupeImage = img;
        this.loupeImageStale = false;
      })
      .catch(() => undefined);
  }

  private showLoupeAt(x: number, y: number): void {
    const img = this.loupeImage;
    if (!img || !this.behaviour.showMagnifier || !this.loupe) {
      this.hideLoupe();
      return;
    }
    const vp = this.viewport();
    const width = LOUPE_WIDTH;
    const height = LOUPE_VIEW_HEIGHT + 26;
    let left = x + LOUPE_OFFSET;
    if (left + width > vp.width - 8) left = x - LOUPE_OFFSET - width;
    let top = y + LOUPE_OFFSET;
    if (top + height > vp.height - 8) top = y - LOUPE_OFFSET - height;
    left = clamp(left, 8, Math.max(8, vp.width - width - 8));
    top = clamp(top, 8, Math.max(8, vp.height - height - 8));
    this.loupe.style.left = `${Math.round(left)}px`;
    this.loupe.style.top = `${Math.round(top)}px`;
    this.loupe.classList.add('visible');
    this.drawLoupe(x, y);
    const rect = this.rect;
    const size = rect && rect.width > 0 && rect.height > 0 ? ` · ${Math.round(rect.width)} × ${Math.round(rect.height)}` : '';
    this.loupeMeta.textContent = `${Math.round(x)}, ${Math.round(y)}${size}`;
  }

  private drawLoupe(cx: number, cy: number): void {
    const img = this.loupeImage;
    if (!img) return;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    const backingW = Math.round(LOUPE_WIDTH * dpr);
    const backingH = Math.round(LOUPE_VIEW_HEIGHT * dpr);
    if (this.loupeCanvas.width !== backingW || this.loupeCanvas.height !== backingH) {
      this.loupeCanvas.width = backingW;
      this.loupeCanvas.height = backingH;
    }
    const ctx = this.loupeCanvas.getContext('2d');
    if (!ctx) return;
    const scaleX = img.naturalWidth / Math.max(1, window.innerWidth);
    const scaleY = img.naturalHeight / Math.max(1, window.innerHeight);
    const viewW = LOUPE_WIDTH / LOUPE_ZOOM;
    const viewH = LOUPE_VIEW_HEIGHT / LOUPE_ZOOM;
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = '#0b1020';
    ctx.fillRect(0, 0, backingW, backingH);
    try {
      ctx.drawImage(
        img,
        (cx - viewW / 2) * scaleX,
        (cy - viewH / 2) * scaleY,
        viewW * scaleX,
        viewH * scaleY,
        0,
        0,
        backingW,
        backingH,
      );
    } catch {
      /* the screenshot may not be decodable yet (zero size); keep the backdrop */
    }
    // Crosshair: dark outline + light core so it reads on any background.
    const mx = Math.round(backingW / 2) + 0.5;
    const my = Math.round(backingH / 2) + 0.5;
    ctx.beginPath();
    ctx.moveTo(mx, 0);
    ctx.lineTo(mx, backingH);
    ctx.moveTo(0, my);
    ctx.lineTo(backingW, my);
    ctx.lineWidth = Math.max(2, Math.round(2 * dpr));
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)';
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(mx, 0);
    ctx.lineTo(mx, backingH);
    ctx.moveTo(0, my);
    ctx.lineTo(backingW, my);
    ctx.lineWidth = Math.max(1, Math.round(dpr));
    ctx.strokeStyle = accentOption(this.prefs.accentColor).color;
    ctx.stroke();
  }

  private hideLoupe(): void {
    if (this.loupe) this.loupe.classList.remove('visible');
  }

  // ---- pointer ------------------------------------------------------------------

  private onPointerDown(event: PointerEvent): void {
    if (!this.host || this.phase === 'busy' || this.sheet) return;
    event.preventDefault();

    // Remove button on a multi-area region.
    const removeBtn = (event.target as HTMLElement | null)?.closest?.('[data-remove-area]') as HTMLElement | null;
    if (removeBtn && this.multi) {
      event.stopPropagation();
      const index = Number(removeBtn.dataset.removeArea);
      if (Number.isInteger(index) && index >= 0 && index < this.areas.length) {
        this.areas.splice(index, 1);
        if (this.phase === 'result') {
          this.result?.remove();
          this.result = null;
          this.cardState = null;
          this.pinned = false;
          this.stage.classList.remove('is-result', 'pinned');
        }
        this.phase = this.rect || this.areas.length ? 'ready' : 'idle';
        this.render();
        this.showBar(this.phase === 'ready');
        this.updateChrome();
      }
      return;
    }
    if (event.button !== 0) return;

    if (this.phase === 'result') {
      // Clicking the page while a result is open starts a new selection.
      this.resetSelection();
    }

    const x = event.clientX;
    const y = event.clientY;
    const target = event.target as HTMLElement | null;
    const handleName = target?.dataset?.h as Handle | undefined;
    const snapped = this.snapPointToText(x, y, event.altKey);
    this.guides = { v: null, h: null };
    this.clearEnhanceHint();

    // A restored (remembered) box is only a suggestion for Enter; any drag
    // starts a fresh selection instead of grabbing or moving the old box.
    const editableRect = this.rect && !this.rectRestored;
    if (this.multi) {
      if (editableRect && handleName) {
        this.drag = {
          mode: handleName,
          startX: x,
          startY: y,
          snappedStartX: snapped.x,
          snappedStartY: snapped.y,
          origin: { ...this.rect! },
        };
      } else if (editableRect && insideRect(x, y, this.rect!)) {
        this.drag = {
          mode: 'move',
          startX: x,
          startY: y,
          snappedStartX: snapped.x,
          snappedStartY: snapped.y,
          origin: { ...this.rect! },
        };
      } else {
        this.drag = {
          mode: 'new',
          startX: x,
          startY: y,
          snappedStartX: snapped.x,
          snappedStartY: snapped.y,
          origin: null,
        };
        this.rect = { x, y, width: 0, height: 0 };
        this.keyboardDraft = false;
        this.rectRestored = false;
        this.showBar(false);
        this.hint.classList.remove('visible');
      }
    } else if (editableRect && handleName) {
      this.drag = {
        mode: handleName,
        startX: x,
        startY: y,
        snappedStartX: snapped.x,
        snappedStartY: snapped.y,
        origin: { ...this.rect! },
      };
    } else if (editableRect && insideRect(x, y, this.rect!)) {
      this.drag = {
        mode: 'move',
        startX: x,
        startY: y,
        snappedStartX: snapped.x,
        snappedStartY: snapped.y,
        origin: { ...this.rect! },
      };
    } else {
      this.drag = {
        mode: 'new',
        startX: x,
        startY: y,
        snappedStartX: snapped.x,
        snappedStartY: snapped.y,
        origin: null,
      };
      this.rect = { x, y, width: 0, height: 0 };
      this.keyboardDraft = false;
      this.rectRestored = false;
      this.showBar(false);
      this.hint.classList.remove('visible');
    }

    try {
      this.stage.setPointerCapture(event.pointerId);
    } catch {
      /* capture is a nicety */
    }
    this.stage.classList.add('dragging');
    this.render();
    if (this.behaviour.showMagnifier) this.showLoupeAt(x, y);
    else this.hideLoupe();
  }

  private onPointerMove(event: PointerEvent): void {
    const x = event.clientX;
    const y = event.clientY;
    if (!this.drag) {
      if (this.phase === 'ready' && this.rect) {
        const handle = handleAt(x, y, this.rect);
        this.stage.style.cursor = handle
          ? cursorFor(handle)
          : insideRect(x, y, this.rect)
            ? 'move'
            : 'crosshair';
        if (handle && this.behaviour.showMagnifier) this.showLoupeAt(x, y);
        else this.hideLoupe();
      } else {
        this.hideLoupe();
      }
      return;
    }
    event.preventDefault();
    const dx = x - this.drag.startX;
    const dy = y - this.drag.startY;
    const vp = this.viewport();
    const bypassSnap = event.altKey;

    if (this.drag.mode === 'new') {
      const p = this.snapPointToText(x, y, bypassSnap);
      this.rect = normalise(this.drag.snappedStartX, this.drag.snappedStartY, p.x, p.y, vp);
      this.guides = { v: p.v ? p.x : null, h: p.h ? p.y : null };
    } else if (this.drag.mode === 'move' && this.drag.origin) {
      const o = this.drag.origin;
      const rawX = clamp(o.x + dx, 0, Math.max(0, vp.width - o.width));
      const rawY = clamp(o.y + dy, 0, Math.max(0, vp.height - o.height));
      const moved = this.snapMovedRect(rawX, rawY, o.width, o.height, vp, bypassSnap);
      this.rect = moved.rect;
      this.guides = { v: moved.v, h: moved.h };
    } else if (this.drag.origin && this.drag.mode !== 'move') {
      const resized = this.snapResizedRect(this.drag.mode, this.drag.origin, dx, dy, vp, bypassSnap);
      this.rect = resized.rect;
      this.guides = { v: resized.v, h: resized.h };
    }
    this.render();
    if (this.behaviour.showMagnifier) this.showLoupeAt(x, y);
    else this.hideLoupe();
  }

  private onPointerUp(event: PointerEvent): void {
    if (!this.drag) return;
    event.preventDefault();
    this.endDrag();
  }

  private endDrag(): void {
    if (!this.drag) return;
    const mode = this.drag.mode;
    this.drag = null;
    this.stage.classList.remove('dragging');
    this.guides = { v: null, h: null };
    this.hideLoupe();
    const rect = this.rect;
    const tooSmall = !rect || rect.width < MIN_SELECTION || rect.height < MIN_SELECTION;
    if (tooSmall) {
      // A real drag that came out too small deserves an explanation; a plain click does not.
      const draggedFar = rect !== null && (rect.width > 3 || rect.height > 3);
      if (this.multi) {
        // Keep a keyboard draft being nudged; discard a discarded mouse draft.
        if (mode === 'new' || !this.keyboardDraft) this.rect = null;
        this.phase = this.rect || this.areas.length ? 'ready' : 'idle';
        this.render();
        this.showBar(this.phase === 'ready');
        this.updateChrome();
        if (mode === 'new' && draggedFar) this.say('warn', this.t('overlay.toast.tooSmall'));
        return;
      }
      this.rect = null;
      this.keyboardDraft = false;
      this.phase = 'idle';
      this.render();
      this.showBar(false);
      this.updateChrome();
      if (mode === 'new' && draggedFar) this.say('warn', this.t('overlay.toast.tooSmall'));
      return;
    }
    if (this.multi) {
      if (mode === 'new') {
        // Mouse-drawn areas are committed straight away. A keyboard draft stays
        // a draft until Enter (or "Add area") commits it.
        this.areas.push({ ...this.rect! });
        this.rect = null;
        this.keyboardDraft = false;
      }
      this.phase = 'ready';
      this.render();
      this.showBar(true);
      this.updateChrome();
      return;
    }
    this.phase = 'ready';
    this.render();
    this.updateChrome();
    // Pre-capture hint: what the engine will do to this crop before reading it.
    void this.refreshEnhanceHint({ ...this.rect! });
    // Remember this box right away, so even with "read on release" turned off
    // the next visit to this page opens with the same spot ready for Enter.
    void this.persistRememberedRect({ ...this.rect! });
    // One gesture: a fresh selection is read straight away, unless the user
    // turned that off. Adjusting an existing box stays a deliberate action.
    if (mode === 'new' && this.behaviour.autoRead) {
      void this.readSelection();
      return;
    }
    this.showBar(true);
  }

  private onViewportChange = (event?: Event): void => {
    if (!this.host || this.phase === 'busy') return;
    if (event && event.type === 'scroll') {
      // Ignore scrolling inside the overlay (e.g. the result text box).
      const target = event.target as Node | null;
      if (target && target !== document && target !== document.documentElement && target !== document.body) {
        return;
      }
    }
    const vp = this.viewport();
    const fit = (r: Rect): Rect => {
      const width = Math.min(r.width, vp.width);
      const height = Math.min(r.height, vp.height);
      return {
        x: clamp(r.x, 0, Math.max(0, vp.width - width)),
        y: clamp(r.y, 0, Math.max(0, vp.height - height)),
        width,
        height,
      };
    };
    if (this.rect) this.rect = fit(this.rect);
    if (this.areas.length) this.areas = this.areas.map(fit);
    this.refreshGeometry();
    this.render();
    if (this.result) this.applyCompactMode();
  };

  // ---- mode helpers ---------------------------------------------------------------

  private primaryAction(): void {
    if (this.phase === 'busy' || this.phase === 'result') return;
    if (this.multi) {
      if (this.rect) {
        this.commitDraft();
        return;
      }
      if (this.areas.length) void this.readMultiAreas();
      return;
    }
    if (this.rect) void this.readSelection();
  }

  private commitDraft(): void {
    if (!this.rect) return;
    if (this.rect.width < MIN_SELECTION || this.rect.height < MIN_SELECTION) {
      this.say('warn', this.t('overlay.toast.selectLarger'));
      return;
    }
    this.areas.push({ ...this.rect });
    this.rect = null;
    this.keyboardDraft = false;
    this.guides = { v: null, h: null };
    this.phase = 'ready';
    this.render();
    this.showBar(true);
    this.updateChrome();
  }

  private toggleMultiMode(): void {
    if (this.phase === 'busy') return;
    this.multi = !this.multi;
    this.result?.remove();
    this.result = null;
    this.stage.classList.remove('is-result');
    this.keyboardDraft = false;
    this.rectRestored = false;
    this.drag = null;
    this.guides = { v: null, h: null };
    this.hideLoupe();
    if (this.multi) {
      const existing = this.rect;
      this.areas = existing && existing.width >= MIN_SELECTION && existing.height >= MIN_SELECTION ? [existing] : [];
      this.rect = null;
      this.phase = this.areas.length ? 'ready' : 'idle';
      this.render();
      this.showBar(this.areas.length > 0);
      this.updateChrome();
      this.say('info', this.t(this.areas.length ? 'overlay.toast.firstAreaKept' : 'overlay.toast.multiPrompt'));
    } else {
      this.rect = null;
      this.areas = [];
      this.phase = 'idle';
      this.render();
      this.showBar(false);
      this.updateChrome();
      this.say('info', this.t('overlay.toast.singleMode'));
    }
  }

  private cycleSnapMode(): void {
    const index = SNAP_CYCLE.indexOf(this.snapMode);
    this.snapMode = SNAP_CYCLE[(index + 1) % SNAP_CYCLE.length];
    this.snapTouched = true;
    this.refreshSnapCandidates();
    this.updateChrome();
    this.say('info', this.t('overlay.snapToast', { mode: this.t(`overlay.snapName.${this.snapMode}` as MessageKey) }));
  }

  // ---- keyboard -----------------------------------------------------------------

  private onKeyDown = (event: KeyboardEvent): void => {
    if (!this.host) return;
    const path = event.composedPath();
    const origin = path[0] as HTMLElement | null;

    // A focused <select> in the overlay owns its keys (arrows, Enter, Escape).
    if (origin && origin.tagName === 'SELECT' && path.includes(this.host)) return;

    // Pinned card: keys that belong to the page (typing, arrows, shortcuts) are
    // left alone. Only keys pressed while focus is inside our card are handled.
    if (this.pinned && this.phase === 'result' && !path.includes(this.host)) return;

    // Walkthrough / cheat sheet are modal: they own every key while open.
    if (this.sheet) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.closeSheet();
        return;
      }
      if (this.sheet === 'cheatsheet' && origin && origin.tagName === 'BUTTON' && (event.key === 'Enter' || event.key === ' ')) {
        return;
      }
      if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        event.stopPropagation();
        if (this.sheet === 'walkthrough') this.dismissWalkthrough();
        return;
      }
      if (event.key === '?' || (event.key === '/' && event.shiftKey)) {
        event.preventDefault();
        event.stopPropagation();
        if (this.sheet === 'cheatsheet') this.toggleCheatsheet(false);
        return;
      }
      if (event.key === 'Tab') return;
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    // Ctrl/Cmd+Enter is the one-keystroke finish: copy the (possibly edited) text and close.
    if (this.phase === 'result' && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      event.stopPropagation();
      void this.copyAndClose();
      return;
    }

    // Typing inside the result card belongs to the user; Escape, undo/redo and
    // plain-Enter (insert newline) are handled here.
    const inResult = this.result !== null && path.includes(this.result);
    if (inResult) {
      const state = this.cardState;
      if (state && (event.ctrlKey || event.metaKey) && !event.altKey) {
        const key = event.key.toLowerCase();
        const editing = path.includes(state.body) || state.card.contains(document.activeElement);
        if (editing && key === 'z') {
          event.preventDefault();
          event.stopPropagation();
          if (event.shiftKey) this.redoEdit(state);
          else this.undoEdit(state);
          return;
        }
        if (editing && key === 'y' && !event.shiftKey) {
          event.preventDefault();
          event.stopPropagation();
          this.redoEdit(state);
          return;
        }
      }
      if (event.key !== 'Escape') return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (this.historyPanel?.classList.contains('visible')) this.toggleHistory(false);
      else if (this.phase === 'busy') this.cancelJob();
      else if (this.phase === 'result') this.closeResult();
      else if (this.rectRestored && !this.keyboardDraft) this.close(); // dismiss the suggestion in one press
      else if (this.rect || this.areas.length) this.resetSelection();
      else this.close();
      return;
    }

    if (this.phase === 'busy' || this.phase === 'result') return;

    // "?" opens the keyboard shortcut cheat sheet from the overlay.
    if (event.key === '?' || (event.key === '/' && event.shiftKey)) {
      event.preventDefault();
      event.stopPropagation();
      this.toggleCheatsheet(true);
      return;
    }

    if (event.ctrlKey || event.metaKey || event.altKey) {
      // Modifier+arrows resize the box; any other modified key belongs to the browser/page.
      if (!event.key.startsWith('Arrow')) return;
    } else if (event.key === 'm' || event.key === 'M') {
      event.preventDefault();
      event.stopPropagation();
      this.toggleMultiMode();
      return;
    } else if (event.key === 's' || event.key === 'S') {
      event.preventDefault();
      event.stopPropagation();
      this.cycleSnapMode();
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      this.primaryAction();
      return;
    }

    if (!event.key.startsWith('Arrow')) return;
    event.preventDefault();
    event.stopPropagation();
    if (this.drag) return; // do not fight an active pointer drag

    const vp = this.viewport();
    const step = event.altKey ? 1 : event.shiftKey ? 20 : 5;

    if (!this.rect) {
      // Keyboard-only users: the first arrow press arms a centred default box,
      // sized from the last selection when there is one.
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowDown') return;
      this.rect = this.defaultKeyboardRect(vp);
      this.phase = 'ready';
      this.keyboardDraft = true;
      this.rectRestored = false;
      this.guides = { v: null, h: null };
      this.render();
      this.updateChrome();
      this.showBar(true);
      void this.refreshEnhanceHint({ ...this.rect });
      return;
    }
    this.rectRestored = false;

    if (event.ctrlKey || event.metaKey) {
      // Ctrl+Arrows resize from the bottom-right corner (top-left stays put).
      const dw = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
      const dh = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
      this.rect = {
        x: this.rect.x,
        y: this.rect.y,
        width: clamp(this.rect.width + dw, MIN_SELECTION, Math.max(MIN_SELECTION, vp.width - this.rect.x)),
        height: clamp(this.rect.height + dh, MIN_SELECTION, Math.max(MIN_SELECTION, vp.height - this.rect.y)),
      };
    } else {
      const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
      const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
      this.rect = {
        x: clamp(this.rect.x + dx, 0, Math.max(0, vp.width - this.rect.width)),
        y: clamp(this.rect.y + dy, 0, Math.max(0, vp.height - this.rect.height)),
        width: this.rect.width,
        height: this.rect.height,
      };
    }
    this.keyboardDraft = true;
    this.phase = 'ready';
    this.guides = { v: null, h: null };
    this.render();
    this.updateChrome();
    this.showBar(true);
    void this.refreshEnhanceHint({ ...this.rect });
  };

  private defaultKeyboardRect(vp: { width: number; height: number }): Rect {
    const saved = this.lastUsedSize;
    const rawWidth = saved ? saved.width : Math.min(560, vp.width * 0.6);
    const rawHeight = saved ? saved.height : Math.min(240, vp.height * 0.35);
    const width = Math.max(MIN_SELECTION, Math.round(Math.min(rawWidth, vp.width)));
    const height = Math.max(MIN_SELECTION, Math.round(Math.min(rawHeight, vp.height)));
    const offset = this.multi ? this.areas.length * 24 : 0;
    const x = clamp(Math.round((vp.width - width) / 2) + offset, 0, Math.max(0, vp.width - width));
    const y = clamp(Math.round((vp.height - height) / 2) + offset, 0, Math.max(0, vp.height - height));
    return { x, y, width, height };
  }

  // ---- remembered selections ------------------------------------------------------

  private selectionScopeKey(): string {
    return `${location.origin}${location.pathname}`;
  }

  private async loadRememberedRect(): Promise<Rect | null> {
    try {
      const stored = await chrome.storage.local.get(LAST_SELECTION_KEY);
      const map = stored?.[LAST_SELECTION_KEY] as Record<string, RememberedEntry> | undefined;
      const entry = map?.[this.selectionScopeKey()];
      if (!entry) return null;
      const values = [entry.x, entry.y, entry.width, entry.height];
      if (!values.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
      const vp = this.viewport();
      const width = Math.min(entry.width, vp.width);
      const height = Math.min(entry.height, vp.height);
      if (width < MIN_SELECTION || height < MIN_SELECTION) return null;
      return {
        x: clamp(entry.x, 0, Math.max(0, vp.width - width)),
        y: clamp(entry.y, 0, Math.max(0, vp.height - height)),
        width,
        height,
      };
    } catch {
      return null;
    }
  }

  private async persistRememberedRect(rect: Rect): Promise<void> {
    if (!this.behaviour.rememberSelection) return;
    try {
      const key = this.selectionScopeKey();
      const stored = await chrome.storage.local.get(LAST_SELECTION_KEY);
      const existing: Record<string, RememberedEntry> = {
        ...((stored?.[LAST_SELECTION_KEY] as Record<string, RememberedEntry> | undefined) ?? {}),
      };
      existing[key] = { x: rect.x, y: rect.y, width: rect.width, height: rect.height, updatedAt: Date.now() };
      const entries = Object.entries(existing).sort(
        (a, b) => Number(b[1]?.updatedAt ?? 0) - Number(a[1]?.updatedAt ?? 0),
      );
      const trimmed: Record<string, RememberedEntry> = {};
      for (const [entryKey, entry] of entries.slice(0, MAX_REMEMBERED_PAGES)) trimmed[entryKey] = entry;
      await chrome.storage.local.set({ [LAST_SELECTION_KEY]: trimmed });
    } catch {
      /* storage failure must never block reading */
    }
  }

  // ---- recognition -----------------------------------------------------------------

  private enterBusy(): void {
    this.phase = 'busy';
    this.stage.classList.add('is-busy');
    this.hideLoupe();
    this.showBar(false);
    this.toast.classList.remove('visible');
    this.updateChrome();
  }

  private async waitForPrefetch(): Promise<void> {
    if (this.prefetchPromise) await this.prefetchPromise.catch(() => undefined);
  }

  private async readSelection(): Promise<void> {
    if (this.phase === 'busy' || !this.rect) return;
    const rect = { ...this.rect };
    if (rect.width < MIN_SELECTION || rect.height < MIN_SELECTION) {
      this.say('warn', this.t('overlay.toast.selectLarger'));
      return;
    }
    this.lastUsedSize = { width: rect.width, height: rect.height };
    void this.persistRememberedRect(rect);

    const job = (this.jobId += 1);
    this.enterBusy();
    this.setProgress(this.t('overlay.progress.capturing'), 0.02);
    try {
      await this.waitForPrefetch();
      if (job !== this.jobId) return;
      // Hide every pixel of ours, then wait for the browser to paint the page
      // without the overlay before asking for the screenshot.
      this.setHostVisible(false);
      await nextPaint();
      await nextPaint();
      const dataUrl = await this.captureWithRetry();
      this.setHostVisible(true);
      if (job !== this.jobId) return;
      this.adoptLoupeImage(dataUrl);
      this.setProgress(this.t('overlay.progress.preparing'), 0.05);
      const cropped = await cropSelection(dataUrl, rect);
      if (job !== this.jobId) return;
      this.lastCapture = {
        kind: 'single',
        crops: [cropped],
        profile: this.prefs.documentProfile,
        language: this.effectiveLanguage(),
      };
      const result = await this.recognise(cropped, job, undefined, this.languageOverridePrefs());
      if (job !== this.jobId) return;
      if (!result.text.trim()) {
        this.endBusy();
        this.say('warn', this.t('overlay.toast.noText'));
        return;
      }
      this.showResult(result);
    } catch (error) {
      if (job !== this.jobId) return;
      this.setHostVisible(true);
      this.endBusy();
      this.say('error', this.friendlyError(error));
    }
  }

  /** OCR language for the next read: the bar override when set, otherwise the settings value. */
  private effectiveLanguage(): string {
    return this.languageOverride ?? this.prefs.language;
  }

  /** Preferences patch sent with a recognition to apply the per-selection language override. */
  private languageOverridePrefs(): Partial<RecognitionPrefs> | undefined {
    return this.languageOverride ? { language: this.languageOverride } : undefined;
  }

  private async readMultiAreas(): Promise<void> {
    if (this.phase === 'busy' || !this.multi) return;
    const rects = this.areas.map((r) => ({ ...r }));
    if (!rects.length) return;
    for (const r of rects) {
      if (r.width < MIN_SELECTION || r.height < MIN_SELECTION) {
        this.say('warn', this.t('overlay.toast.selectLarger'));
        return;
      }
    }
    for (const r of rects) this.lastUsedSize = { width: r.width, height: r.height };

    const job = (this.jobId += 1);
    this.enterBusy();
    this.setProgress(this.t('overlay.progress.capturing'), 0.02);
    try {
      await this.waitForPrefetch();
      if (job !== this.jobId) return;
      this.setHostVisible(false);
      await nextPaint();
      await nextPaint();
      const dataUrl = await this.captureWithRetry();
      this.setHostVisible(true);
      if (job !== this.jobId) return;
      this.adoptLoupeImage(dataUrl);
      this.setProgress(this.t('overlay.progress.preparing'), 0.05);
      const crops: string[] = [];
      for (const r of rects) {
        if (job !== this.jobId) return;
        crops.push(await cropSelection(dataUrl, r));
      }
      this.lastCapture = {
        kind: 'multi',
        crops: [...crops],
        profile: this.prefs.documentProfile,
        language: this.effectiveLanguage(),
      };
      const overrides = this.languageOverridePrefs();
      const results: OCRResult[] = [];
      for (let i = 0; i < crops.length; i += 1) {
        if (job !== this.jobId) return;
        const result = await this.recognise(crops[i], job, { index: i + 1, total: crops.length }, overrides);
        if (job !== this.jobId) return;
        results.push(result);
      }
      const combined = await combineResults(results, crops);
      if (job !== this.jobId) return;
      if (!combined.text.trim()) {
        this.endBusy();
        this.say('warn', this.t('overlay.toast.noTextMulti'));
        return;
      }
      this.showResult(combined);
    } catch (error) {
      if (job !== this.jobId) return;
      this.setHostVisible(true);
      this.endBusy();
      this.say('error', this.friendlyError(error));
    }
  }

  private async readWindow(): Promise<void> {
    if (this.phase === 'busy') return;
    const job = (this.jobId += 1);
    this.enterBusy();
    this.setProgress(this.t('overlay.progress.capturing'), 0.05);
    try {
      await this.waitForPrefetch();
      if (job !== this.jobId) return;
      this.setHostVisible(false);
      await nextPaint();
      await nextPaint();
      const dataUrl = await this.captureWithRetry();
      this.setHostVisible(true);
      if (job !== this.jobId) return;
      this.adoptLoupeImage(dataUrl);
      this.lastCapture = {
        kind: 'window',
        crops: [dataUrl],
        profile: this.prefs.documentProfile,
        language: this.effectiveLanguage(),
      };
      const result = await this.recognise(dataUrl, job, undefined, this.languageOverridePrefs());
      if (job !== this.jobId) return;
      if (!result.text.trim()) {
        this.endBusy();
        this.say('warn', this.t('overlay.toast.noText'));
        return;
      }
      this.showResult(result);
    } catch (error) {
      if (job !== this.jobId) return;
      this.setHostVisible(true);
      this.endBusy();
      this.say('error', this.friendlyError(error));
    }
  }

  private async readPage(): Promise<void> {
    if (this.phase === 'busy') return;
    const job = (this.jobId += 1);
    this.enterBusy();
    this.setProgress(this.t('overlay.progress.page'), 0.05);
    try {
      await this.waitForPrefetch();
      if (job !== this.jobId) return;
      this.setHostVisible(false);
      await nextPaint();
      await nextPaint();
      const stitched = await captureFullPage(
        () => this.captureWithRetry(),
        () => job !== this.jobId,
      );
      this.setHostVisible(true);
      if (job !== this.jobId) return;
      // The old loupe image shows the pre-capture viewport; refresh it lazily.
      this.loupeImageStale = true;
      this.setProgress(this.t('overlay.progress.preparing'), 0.08);
      this.lastCapture = {
        kind: 'page',
        crops: [stitched],
        profile: this.prefs.documentProfile,
        language: this.effectiveLanguage(),
      };
      const result = await this.recognise(stitched, job, undefined, this.languageOverridePrefs());
      if (job !== this.jobId) return;
      if (!result.text.trim()) {
        this.endBusy();
        this.say('warn', this.t('overlay.toast.noText'));
        return;
      }
      this.showResult(result);
    } catch (error) {
      if (job !== this.jobId) return;
      this.setHostVisible(true);
      this.endBusy();
      this.say('error', this.friendlyError(error));
    }
  }

  /** Copy whatever is in the result box (it may have been edited), then get out of the way. */
  private async copyAndClose(): Promise<void> {
    if (!this.result) return;
    if (this.cardState) this.learnCorrections(this.cardState);
    const body = this.result.querySelector<HTMLElement>('.text');
    const copied = await this.copyText(body ? extractEditableText(body) : '');
    if (!copied) {
      // Keep the card open so the user can select and copy by hand.
      this.say('warn', this.t('overlay.toast.copyBlocked'));
      return;
    }
    // Copy & close finishes the session: remove the card, selection and shadow.
    this.close();
  }

  private endBusy(): void {
    this.requestId = null;
    this.activeArea = null;
    this.stage.classList.remove('is-busy');
    this.showProgress(false);
    this.phase = this.rect || (this.multi && this.areas.length) ? 'ready' : 'idle';
    this.render();
    this.showBar(this.phase === 'ready');
    this.updateChrome();
  }

  private async captureWithRetry(): Promise<string> {
    let lastError = this.t('overlay.error.screenshotFailed');
    for (let attempt = 0; attempt <= CAPTURE_RETRIES; attempt += 1) {
      const response = (await chrome.runtime.sendMessage({
        type: MSG.captureTab,
        target: TARGET.serviceWorker,
      })) as { ok?: boolean; dataUrl?: string; error?: string } | undefined;

      if (!response) throw new Error(this.t('overlay.error.screenshotFailed'));
      if (response.ok && response.dataUrl) return response.dataUrl;

      lastError = response.error || lastError;
      // Chrome limits captureVisibleTab calls per second; back off and retry.
      if (/MAX_CAPTURE|per second|quota/i.test(lastError) && attempt < CAPTURE_RETRIES) {
        await delay(CAPTURE_RETRY_DELAY_MS);
        continue;
      }
      break;
    }
    throw new Error(
      /activeTab|not allowed|cannot access|not visible/i.test(lastError)
        ? this.t('overlay.error.captureBlocked')
        : lastError,
    );
  }

  private async recognise(
    imageData: string,
    job: number,
    area?: { index: number; total: number },
    overrides?: Partial<RecognitionPrefs>,
  ): Promise<OCRResult> {
    const requestId = newId();
    this.requestId = requestId;
    this.activeArea = area ?? null;
    const label = area
      ? this.t('overlay.progress.area', {
          index: area.index,
          total: area.total,
          status: this.t('overlay.progress.reading'),
        })
      : this.t('overlay.progress.reading');
    this.setProgress(label, area ? (area.index - 1) / area.total : 0.08);

    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(this.t('overlay.error.timeout'))), RECOGNISE_TIMEOUT_MS);
    });
    try {
      const pending = chrome.runtime.sendMessage({
        type: MSG.recognize,
        target: TARGET.serviceWorker,
        requestId,
        imageData,
        ...(overrides ? { prefs: overrides } : {}),
      }) as Promise<{ ok?: boolean; result?: OCRResult; error?: string } | undefined>;
      const response = await Promise.race([pending, timeout]);
      if (job !== this.jobId) throw new CancelledError();
      if (!response) throw new Error(this.t('overlay.error.noResponse'));
      if (response.ok === false) throw new Error(response.error || this.t('overlay.error.recognitionFailed'));
      if (!response.result) throw new Error(this.t('overlay.error.noResult'));
      return response.result;
    } finally {
      if (timer) clearTimeout(timer);
      if (this.activeArea === area) this.activeArea = null;
    }
  }

  private cancelJob(): void {
    if (this.phase !== 'busy') return;
    this.sendCancel();
    this.jobId += 1; // any late answer is now ignored
    this.setHostVisible(true);
    if (this.rereadFromCard && this.result) {
      // A re-read started from the open result card: put the card back in charge.
      this.rereadFromCard = false;
      this.requestId = null;
      this.activeArea = null;
      this.phase = 'result';
      this.stage.classList.remove('is-busy');
      this.result.classList.remove('busy');
      this.showProgress(false);
      this.say('info', this.t('overlay.toast.cancelled'));
      return;
    }
    this.endBusy();
    this.say('info', this.t('overlay.toast.cancelled'));
  }

  private handleIncoming(message: IncomingMessage): void {
    if (!message || message.target !== TARGET.content) return;
    if (message.type === MSG.ocrArm) {
      this.open({ multi: Boolean(message.multi) });
      return;
    }
    if (message.type === MSG.ocrCapture && (message.mode === 'window' || message.mode === 'page')) {
      this.open({ capture: message.mode });
      return;
    }
    if (message.type === MSG.ocrProgress && message.progress) {
      if (this.phase !== 'busy') return;
      if (message.requestId && this.requestId && message.requestId !== this.requestId) return;
      const p = message.progress;
      const fraction = clamp(p.progress ?? 0, 0, 1);
      const status = this.localiseStatus(p.status || 'Working');
      if (this.activeArea) {
        const { index, total } = this.activeArea;
        this.setProgress(
          this.t('overlay.progress.area', { index, total, status }),
          (index - 1 + fraction) / total,
        );
      } else {
        this.setProgress(status, fraction);
      }
    }
  }

  // ---- status / warnings localization ------------------------------------------------

  private localiseStatus(status: string): string {
    const raw = status.trim();
    if (!raw) return this.t('common.working');
    const choosing = /^choosing settings:\s*(.+)$/i.exec(raw);
    if (choosing) return this.t('status.choosingSettings', { status: this.localiseStatus(choosing[1]) });
    const key = STATUS_KEYS[raw.toLowerCase()];
    if (key) return this.t(key);
    return raw.charAt(0).toUpperCase() + raw.slice(1);
  }

  // ---- result card ------------------------------------------------------------------

  private showResult(result: OCRResult): void {
    this.phase = 'result';
    this.requestId = null;
    this.activeArea = null;
    this.rereadFromCard = false;
    this.stage.classList.remove('is-busy', 'pinned');
    this.stage.classList.add('is-result');
    this.pinned = false;
    this.showProgress(false);
    this.hideLoupe();
    this.clearEnhanceHint();
    this.result?.remove();
    this.cardState = null;
    this.updateChrome();

    const q = result.quality;
    const corrected = applyWordCorrections(result.text, this.corrections);
    const displayText = corrected.text;
    const hasImage = Boolean(result.previewDataUrl);

    const card = el('section', 'result visible');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', this.t('result.title'));
    card.setAttribute('data-quickocr', 'result');

    // Header (also the drag handle): title, confidence, pin, close.
    const head = el('div', 'result-head');
    const title = el('div', 'result-title', this.t('result.title'));
    const confPill = el(
      'span',
      `pill ${q.needsReview ? 'warn' : 'ok'}`,
      this.t('result.confidence', { percent: Math.round(result.confidence) }),
    );
    confPill.title = this.t('result.confidenceTitle');
    const pinBtn = this.button('', 'icon-btn pin-btn', () => this.togglePin(), this.t('result.pinTitle'));
    pinBtn.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4h6l-1 6 4 3v2H6v-2l4-3-1-6z"/><path d="M12 15v6"/></svg>';
    pinBtn.setAttribute('aria-pressed', 'false');
    head.appendChild(title);
    head.appendChild(confPill);
    head.appendChild(pinBtn);
    head.appendChild(this.button('✕', 'icon-btn', () => this.closeResult(), this.t('result.closeTitle')));
    this.makeDraggable(card, head);

    const scroll = el('div', 'result-scroll');

    const notice = el('div', 'notice', this.t('result.lowConfidence'));
    notice.hidden = !q.needsReview;

    // Live meta pills: counts and format are refreshed on every edit.
    const meta = el('div', 'meta');
    const countsPill = el('span', 'pill counts-pill');
    const formatPill = el('span', 'pill format-pill');
    meta.appendChild(countsPill);
    meta.appendChild(el('span', 'pill', this.t('result.seconds', { seconds: (q.durationMs / 1000).toFixed(1) })));
    if (result.areaCount && result.areaCount > 1) {
      meta.appendChild(el('span', 'pill', this.t('result.areas', { count: result.areaCount })));
    }
    meta.appendChild(formatPill);
    const offlinePill = el('span', 'pill offline-pill');
    offlinePill.title = this.t('result.offlineTitle');
    offlinePill.appendChild(el('span', 'offline-dot'));
    offlinePill.appendChild(document.createTextNode(this.t('result.offlineBadge')));
    meta.appendChild(offlinePill);
    if (typeof result.engineLoadMs === 'number' && result.engineLoadMs > 0) {
      const loadPill = el(
        'span',
        'pill engine-pill',
        this.t('result.engineLoaded', { seconds: (result.engineLoadMs / 1000).toFixed(1) }),
      );
      loadPill.title = this.t('result.engineLoaded', { seconds: (result.engineLoadMs / 1000).toFixed(1) });
      meta.appendChild(loadPill);
    }
    if (corrected.applied > 0) {
      meta.appendChild(el('span', 'pill', this.t('result.correctionsApplied', { count: corrected.applied })));
    }
    if (q.inverted) meta.appendChild(el('span', 'pill', this.t('result.lightOnDark')));
    for (const warning of q.warnings.slice(0, 2)) {
      meta.appendChild(el('span', 'pill warn', localizeWarning(this.t, warning)));
    }

    // Side-by-side preview + editable text.
    const main = el('div', 'result-main');
    if (hasImage) {
      const previewPane = el('div', 'preview-pane');
      const previewLabel = el('span', 'preview-label', this.t('result.previewLabel'));
      const previewImg = document.createElement('img');
      previewImg.src = result.previewDataUrl!;
      previewImg.alt = this.t('result.imageAlt');
      previewImg.draggable = false;
      previewPane.appendChild(previewLabel);
      previewPane.appendChild(previewImg);
      main.appendChild(previewPane);
    }

    const body = el('div', 'text');
    body.contentEditable = 'true';
    body.spellcheck = false;
    body.tabIndex = 0;
    body.setAttribute('role', 'textbox');
    body.setAttribute('aria-multiline', 'true');
    body.setAttribute('aria-label', this.t('result.textAria'));
    const lowCount = this.renderResultText(body, displayText, result.wordConfidences);
    main.appendChild(body);

    const legend = el('div', 'legend');
    legend.hidden = lowCount === 0;
    legend.appendChild(el('span', 'legend-swatch'));
    legend.appendChild(document.createTextNode(this.t('result.highlightLegend')));

    // Tool row: undo/redo, side-by-side, copy as, send to, export.
    const tools = el('div', 'result-tools');
    const undoBtn = this.button(
      this.t('result.undo'),
      'btn btn-soft btn-tool',
      () => {
        const state = this.cardState;
        if (state) this.undoEdit(state);
      },
      this.t('result.undoTitle'),
    );
    const redoBtn = this.button(
      this.t('result.redo'),
      'btn btn-soft btn-tool',
      () => {
        const state = this.cardState;
        if (state) this.redoEdit(state);
      },
      this.t('result.redoTitle'),
    );
    const sideBtn = this.button(
      this.t('result.sideBySide'),
      'btn btn-soft btn-tool',
      () => {
        const state = this.cardState;
        if (state) this.toggleSideBySide(state);
      },
      this.t('result.sideBySideTitle'),
    );
    sideBtn.disabled = !hasImage;
    const copyAsBtn = this.button(
      this.t('result.copyAs'),
      'btn btn-soft btn-tool',
      () => {
        const state = this.cardState;
        if (state) this.toggleOptions(state, 'copy');
      },
      this.t('result.copyAsTitle'),
    );
    copyAsBtn.dataset.option = 'copy';
    const sendBtn = this.button(
      this.t('result.sendTo'),
      'btn btn-soft btn-tool',
      () => {
        const state = this.cardState;
        if (state) this.toggleOptions(state, 'send');
      },
      this.t('result.sendToTitle'),
    );
    sendBtn.dataset.option = 'send';
    const exportBtn = this.button(
      this.t('result.export'),
      'btn btn-soft btn-tool',
      () => {
        const state = this.cardState;
        if (state) this.toggleOptions(state, 'export');
      },
      this.t('result.exportTitle'),
    );
    exportBtn.dataset.option = 'export';
    tools.appendChild(undoBtn);
    tools.appendChild(redoBtn);
    tools.appendChild(sideBtn);
    tools.appendChild(copyAsBtn);
    tools.appendChild(sendBtn);
    tools.appendChild(exportBtn);

    const optionsRow = el('div', 'option-row');
    optionsRow.hidden = true;

    // Copy status, shown inside the card where the user is looking.
    const copyState = el('div', 'copy-state');
    copyState.setAttribute('role', 'status');
    const setCopyState = (tone: 'ok' | 'warn', message: string) => {
      copyState.dataset.tone = tone;
      copyState.textContent = message;
      copyState.classList.add('visible');
    };

    // Translation row + panels (opt-in; off by default).
    const translateRow = el('div', 'result-section-row');
    translateRow.appendChild(el('span', 'row-label', this.t('result.translateTo')));
    const translateSelect = document.createElement('select');
    translateSelect.className = 'result-select translate-target';
    translateSelect.setAttribute('aria-label', this.t('result.translateTo'));
    for (const language of TRANSLATION_LANGUAGES) {
      const option = document.createElement('option');
      option.value = language.code;
      option.textContent = this.languageDisplayName(language);
      option.lang = language.tag;
      translateSelect.appendChild(option);
    }
    translateSelect.value = TRANSLATION_LANGUAGES.some((language) => language.code === this.translationTarget)
      ? this.translationTarget
      : this.lang === 'de'
        ? 'en'
        : 'de';
    const translateBtn = this.button(
      this.t('result.translate'),
      'btn btn-soft btn-tool',
      () => void this.translateCard(),
      this.t('result.translateTo'),
    );
    translateRow.appendChild(translateSelect);
    translateRow.appendChild(translateBtn);

    const translateNotice = el('div', 'notice-inline');
    translateNotice.hidden = true;

    const translationPanel = el('div', 'translation-panel');
    translationPanel.hidden = true;
    const translationHead = el('div', 'translation-head');
    const translationTitle = el('span', 'translation-title');
    const translationCopyBtn = this.button(
      this.t('result.translationCopy'),
      'btn btn-soft btn-tool',
      () => void this.copyTranslation(),
      this.t('result.translationCopy'),
    );
    const translationUseBtn = this.button(
      this.t('result.translationReplace'),
      'btn btn-soft btn-tool',
      () => this.useTranslation(),
      this.t('result.translationReplaceTitle'),
    );
    const translationCloseBtn = this.button(
      '✕',
      'icon-btn',
      () => {
        const state = this.cardState;
        if (state) state.translationPanel.hidden = true;
      },
      this.t('result.translationCloseTitle'),
    );
    translationHead.appendChild(translationTitle);
    translationHead.appendChild(translationCopyBtn);
    translationHead.appendChild(translationUseBtn);
    translationHead.appendChild(translationCloseBtn);
    const translationText = el('pre', 'translation-text');
    translationPanel.appendChild(translationHead);
    translationPanel.appendChild(translationText);

    // Batch re-read row (content type + language) for the capture behind this card.
    let rereadSelect: HTMLSelectElement | null = null;
    let rereadLangSelect: HTMLSelectElement | null = null;
    let rereadBtn: HTMLButtonElement | null = null;
    let rereadRow: HTMLElement | null = null;
    if (this.lastCapture) {
      rereadRow = el('div', 'result-section-row reread-row');
      rereadRow.appendChild(el('span', 'row-label', this.t('result.rereadLabel')));
      rereadSelect = document.createElement('select');
      rereadSelect.className = 'result-select reread-profile';
      rereadSelect.setAttribute('aria-label', this.t('result.rereadProfileAria'));
      const profileKeys: Record<DocumentProfile, MessageKey> = {
        auto: 'settings.profile.auto',
        document: 'settings.profile.document',
        screenshot: 'settings.profile.screenshot',
        handwriting: 'settings.profile.handwriting',
        code: 'settings.profile.code',
      };
      for (const profile of ['auto', 'document', 'screenshot', 'handwriting', 'code'] as DocumentProfile[]) {
        const option = document.createElement('option');
        option.value = profile;
        option.textContent = this.t(profileKeys[profile]);
        rereadSelect.appendChild(option);
      }
      rereadSelect.value = this.lastCapture.profile;
      rereadLangSelect = document.createElement('select');
      rereadLangSelect.className = 'result-select reread-language';
      rereadLangSelect.setAttribute('aria-label', this.t('result.rereadLanguageAria'));
      const codes = OCR_LANGUAGES.map((language) => language.code);
      if (!codes.includes(this.lastCapture.language)) codes.unshift(this.lastCapture.language);
      for (const code of codes) {
        const option = document.createElement('option');
        option.value = code;
        option.textContent = ocrLanguageName(code, this.lang);
        option.lang = this.lang;
        rereadLangSelect.appendChild(option);
      }
      rereadLangSelect.value = this.lastCapture.language;
      rereadBtn = this.button(
        this.t('result.rereadButton'),
        'btn btn-soft btn-tool',
        () => {
          const state = this.cardState;
          if (state?.rereadSelect && state.rereadLangSelect) {
            void this.reRead(state.rereadSelect.value as DocumentProfile, state.rereadLangSelect.value);
          }
        },
        this.t('result.rereadTitle'),
      );
      rereadRow.appendChild(rereadSelect);
      rereadRow.appendChild(rereadLangSelect);
      rereadRow.appendChild(rereadBtn);
    }

    const foot = el('div', 'result-foot');
    const copyAndClosePrimary = this.button(
      '',
      'btn btn-primary',
      () => void this.copyAndClose(),
      this.t('result.copyCloseTitle'),
    );
    copyAndClosePrimary.appendChild(document.createTextNode(`${this.t('result.copyClose')} `));
    const kbd = document.createElement('kbd');
    kbd.textContent = `${this.t('key.ctrl')}+Enter`;
    copyAndClosePrimary.appendChild(kbd);
    foot.appendChild(copyAndClosePrimary);
    foot.appendChild(
      this.button(this.t('result.copy'), 'btn btn-soft', async () => {
        const state = this.cardState;
        const ok = await this.copyText(extractEditableText(body));
        if (!state || this.cardState !== state) return;
        if (ok) this.learnCorrections(state);
        state.setCopyState(ok ? 'ok' : 'warn', ok ? this.t('result.copied') : this.t('result.copyBlocked'));
      }),
    );
    const copyImageBtn = this.button(
      this.t('result.image'),
      'btn btn-soft',
      async () => {
        const ok = await this.copyImage(result.previewDataUrl);
        const state = this.cardState;
        if (!state) return;
        state.setCopyState(ok ? 'ok' : 'warn', ok ? this.t('result.imageCopied') : this.t('result.imageFailed'));
      },
      this.t('result.imageTitle'),
    );
    copyImageBtn.disabled = !hasImage;
    foot.appendChild(copyImageBtn);
    if (this.prefs.historyEnabled) {
      foot.appendChild(
        this.button(this.t('history.button'), 'btn btn-soft', () => this.toggleHistory(), this.t('history.title')),
      );
    }
    foot.appendChild(
      this.button(this.t('result.newArea'), 'btn btn-soft', () => this.resetSelection(), this.t('result.newAreaTitle')),
    );
    const sponsorBtn = this.button(
      this.t('result.sponsor'),
      'btn btn-tool sponsor-btn',
      () => this.openSponsor(),
      this.t('result.sponsorTitle'),
    );
    sponsorBtn.insertAdjacentHTML(
      'afterbegin',
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s-7.5-4.6-10-9.3C.3 8.2 2.2 4.5 5.6 4.5c1.9 0 3.4 1 4.4 2.5 1-1.5 2.5-2.5 4.4-2.5 3.4 0 5.3 3.7 3.6 7.2C19.5 16.4 12 21 12 21z"/></svg>',
    );
    foot.appendChild(sponsorBtn);

    scroll.appendChild(notice);
    scroll.appendChild(meta);
    scroll.appendChild(main);
    scroll.appendChild(legend);
    scroll.appendChild(tools);
    scroll.appendChild(optionsRow);
    scroll.appendChild(translateRow);
    scroll.appendChild(translateNotice);
    scroll.appendChild(translationPanel);
    if (rereadRow) scroll.appendChild(rereadRow);
    scroll.appendChild(copyState);
    card.appendChild(head);
    card.appendChild(scroll);
    card.appendChild(foot);

    const state: ResultCardState = {
      card,
      pinBtn,
      body,
      counts: countsPill,
      formatPill,
      legend,
      undoBtn,
      redoBtn,
      sideBtn,
      optionsRow,
      translateSelect,
      translateBtn,
      translateNotice,
      translationTitle,
      translationText,
      translationPanel,
      rereadSelect,
      rereadLangSelect,
      rereadBtn,
      copyState,
      setCopyState,
      edits: [],
      editIndex: -1,
      lastEditAt: 0,
      baselineTokens: tokenizeWords(displayText),
      learnTimer: null,
      activeOptions: null,
      lastFormat: detectFormat(displayText),
      hasImage,
    };

    body.addEventListener('input', () => {
      if (this.cardState === state) this.recordEdit(state);
    });
    body.addEventListener('paste', (event) => {
      if (this.cardState !== state) return;
      event.preventDefault();
      const text = (event.clipboardData?.getData('text/plain') ?? '').replace(/\r\n?/g, '\n');
      // Insert as plain text only (no pasted fonts/colours); browsers accept
      // newlines here and create block/line-break nodes that we flatten again.
      if (text) document.execCommand('insertText', false, text);
    });

    this.shadow?.appendChild(card);
    this.result = card;
    this.cardState = state;
    this.applyCompactMode();
    state.edits = [captureEditSnapshot(body)];
    state.editIndex = 0;
    this.updateUndoButtons(state);
    this.updateCounts(state);
    this.updateFormatPill(state);
    void this.addHistoryEntry(displayText, result.confidence);

    // Put the text on the clipboard straight away: the most common next step is
    // paste. Chrome may refuse without a user gesture, so say so when it does.
    if (this.behaviour.autoCopy) {
      void this.copyText(displayText).then((ok) => {
        if (this.cardState !== state) return; // the card was closed meanwhile
        state.setCopyState(
          ok ? 'ok' : 'warn',
          ok ? this.t('result.autoCopied') : this.t('result.notCopied'),
        );
      });
    }
    body.focus();
    selectAll(body);
  }

  private closeResult(): void {
    if (this.cardState) this.learnCorrections(this.cardState);
    if (this.cardState) this.clearLearnTimer(this.cardState);
    if (!this.multi) {
      // Closing the result in single-area mode ends the whole session, so no
      // selection box, dimmed overlay or shadow is left behind on the page.
      this.close();
      return;
    }
    this.result?.remove();
    this.result = null;
    this.cardState = null;
    this.pinned = false;
    this.rereadFromCard = false;
    this.stage.classList.remove('is-result', 'pinned');
    this.hideToastNow();
    // In multi-area mode the result closes back to the chosen areas.
    this.phase = this.rect || this.areas.length ? 'ready' : 'idle';
    this.render();
    this.showBar(this.phase === 'ready');
    this.updateChrome();
  }

  // ---- result card: text, counts, highlights, edits --------------------------------

  /** Fill the editable text box and wrap low-confidence words in highlight spans. */
  private renderResultText(body: HTMLElement, text: string, confidences?: number[]): number {
    body.textContent = '';
    const tokens = text.match(/\S+|\s+/g) ?? [];
    let wordIndex = -1;
    let lowCount = 0;
    for (const token of tokens) {
      if (/^\s+$/.test(token)) {
        body.appendChild(document.createTextNode(token));
        continue;
      }
      wordIndex += 1;
      const confidence =
        confidences && wordIndex < confidences.length && typeof confidences[wordIndex] === 'number'
          ? confidences[wordIndex]
          : -1;
      if (confidence >= 0 && confidence < LOW_WORD_THRESHOLD) {
        const span = document.createElement('span');
        span.className = 'low-word';
        span.dataset.confidence = String(Math.round(confidence));
        span.title = this.t('result.lowWordTitle', { percent: Math.round(confidence) });
        span.textContent = token;
        body.appendChild(span);
        lowCount += 1;
      } else {
        body.appendChild(document.createTextNode(token));
      }
    }
    return lowCount;
  }

  private updateCounts(state: ResultCardState): void {
    const text = extractEditableText(state.body);
    const words = wordCount(text);
    const characters = text.length;
    const normalised = text.replace(/\r\n?/g, '\n');
    const lines = normalised.length === 0 ? 0 : normalised.split('\n').length;
    state.counts.textContent = this.t('result.counts', {
      words: this.t(words === 1 ? 'result.wordsOne' : 'result.wordsOther', { count: words }),
      characters: this.t(characters === 1 ? 'result.charsOne' : 'result.charsOther', { count: characters }),
      lines: this.t(lines === 1 ? 'result.linesOne' : 'result.linesOther', { count: lines }),
    });
  }

  private updateFormatPill(state: ResultCardState): void {
    const text = extractEditableText(state.body);
    const detection = detectFormat(text);
    state.lastFormat = detection;
    let summary: string;
    if (detection.kind === 'code') {
      summary = detection.language
        ? this.t('result.formatCode', { language: detection.language })
        : this.t('result.formatCodePlain');
    } else if (detection.kind === 'table' && detection.table) {
      summary = this.t('result.formatTable', {
        rows: detection.table.rows.length,
        cols: detection.table.columns,
      });
    } else {
      summary = this.t('result.formatText');
    }
    state.formatPill.textContent = this.t('result.formatLabel', { format: summary });
    state.formatPill.dataset.kind = detection.kind;
  }

  private refreshCardDerived(state: ResultCardState): void {
    this.updateCounts(state);
    this.updateFormatPill(state);
  }

  private updateUndoButtons(state: ResultCardState): void {
    state.undoBtn.disabled = state.editIndex <= 0;
    state.redoBtn.disabled = state.editIndex < 0 || state.editIndex >= state.edits.length - 1;
  }

  private recordEdit(state: ResultCardState): void {
    const snapshot = captureEditSnapshot(state.body);
    const current = state.edits[state.editIndex];
    if (current && current.html === snapshot.html) {
      this.updateUndoButtons(state);
      return;
    }
    const now = Date.now();
    const atTip = state.editIndex === state.edits.length - 1;
    // Group rapid keystrokes into one undo step.
    if (now - state.lastEditAt < EDIT_GROUP_MS && atTip && state.editIndex > 0) {
      state.edits[state.editIndex] = snapshot;
    } else {
      state.edits = state.edits.slice(0, state.editIndex + 1);
      state.edits.push(snapshot);
      if (state.edits.length > MAX_EDIT_HISTORY) state.edits.shift();
      state.editIndex = state.edits.length - 1;
    }
    state.lastEditAt = now;
    this.updateUndoButtons(state);
    this.refreshCardDerived(state);
    this.scheduleLearnCorrections(state);
  }

  private applyEditSnapshot(state: ResultCardState, snapshot: EditSnapshot): void {
    state.body.innerHTML = snapshot.html;
    setCaretOffsets(state.body, snapshot.start, snapshot.end);
    state.lastEditAt = 0;
    state.baselineTokens = tokenizeWords(extractEditableText(state.body));
    this.updateUndoButtons(state);
    this.refreshCardDerived(state);
  }

  private undoEdit(state: ResultCardState): void {
    if (state.editIndex <= 0) return;
    this.clearLearnTimer(state);
    state.editIndex -= 1;
    this.applyEditSnapshot(state, state.edits[state.editIndex]);
  }

  private redoEdit(state: ResultCardState): void {
    if (state.editIndex < 0 || state.editIndex >= state.edits.length - 1) return;
    this.clearLearnTimer(state);
    state.editIndex += 1;
    this.applyEditSnapshot(state, state.edits[state.editIndex]);
  }

  // ---- result card: learned word corrections -----------------------------------------

  private clearLearnTimer(state: ResultCardState): void {
    if (state.learnTimer) clearTimeout(state.learnTimer);
    state.learnTimer = null;
  }

  private scheduleLearnCorrections(state: ResultCardState): void {
    if (state.learnTimer) clearTimeout(state.learnTimer);
    state.learnTimer = setTimeout(() => {
      state.learnTimer = null;
      if (this.cardState === state) this.learnCorrections(state);
    }, LEARN_DEBOUNCE_MS);
  }

  /**
   * Compare the current text with the last baseline and remember single-word
   * corrections (e.g. "fixure" -> "fixture") so future OCR results fix them too.
   */
  private learnCorrections(state: ResultCardState): void {
    this.clearLearnTimer(state);
    const currentTokens = tokenizeWords(extractEditableText(state.body));
    const pairs = diffWordCorrections(state.baselineTokens, currentTokens);
    state.baselineTokens = currentTokens;
    const learned: Array<[string, string]> = [];
    for (const [from, to] of pairs) {
      if (!from || !to || from === to) continue;
      if (from.length < 2) continue;
      if (this.corrections[from] === to) continue;
      this.corrections[from] = to;
      learned.push([from, to]);
    }
    if (!learned.length) return;
    const entries = Object.entries(this.corrections);
    if (entries.length > MAX_CORRECTIONS) {
      const trimmed: Record<string, string> = {};
      for (const [from, to] of entries.slice(entries.length - MAX_CORRECTIONS)) trimmed[from] = to;
      this.corrections = trimmed;
    }
    void chrome.storage.local.set({ [CORRECTIONS_KEY]: this.corrections }).catch(() => undefined);
    if (learned.length === 1) {
      this.say('info', this.t('result.learnedCorrection', { from: learned[0][0], to: learned[0][1] }));
    } else {
      this.say('info', this.t('result.learnedCorrections', { count: learned.length }));
    }
  }

  // ---- result card: side-by-side, pin, options, copy/send/export ---------------------

  private toggleSideBySide(state: ResultCardState): void {
    if (!state.hasImage) return;
    const wide = state.card.classList.toggle('wide');
    state.sideBtn.textContent = this.t(wide ? 'result.hideImage' : 'result.sideBySide');
    state.sideBtn.classList.toggle('active', wide);
    const title = this.t('result.sideBySideTitle');
    state.sideBtn.title = title;
    state.sideBtn.setAttribute('aria-label', title);
  }

  private togglePin(force?: boolean, silent = false): void {
    if (!this.result) return;
    const next = force ?? !this.pinned;
    this.pinned = next;
    this.stage.classList.toggle('pinned', next);
    const state = this.cardState;
    if (state) {
      state.card.classList.toggle('pinned', next);
      state.pinBtn.classList.toggle('active', next);
      state.pinBtn.setAttribute('aria-pressed', String(next));
      const title = this.t(next ? 'result.unpinTitle' : 'result.pinTitle');
      state.pinBtn.title = title;
      state.pinBtn.setAttribute('aria-label', title);
    }
    if (!silent) this.say('info', this.t(next ? 'result.pinnedToast' : 'result.unpinnedToast'));
  }

  private markToolButtons(state: ResultCardState): void {
    state.card.querySelectorAll<HTMLButtonElement>('.result-tools [data-option]').forEach((button) => {
      button.classList.toggle('active', button.dataset.option === state.activeOptions);
    });
  }

  private closeOptions(state: ResultCardState): void {
    state.activeOptions = null;
    state.optionsRow.hidden = true;
    state.optionsRow.textContent = '';
    this.markToolButtons(state);
  }

  private toggleOptions(state: ResultCardState, kind: 'copy' | 'send' | 'export'): void {
    if (state.activeOptions === kind) {
      this.closeOptions(state);
      return;
    }
    state.activeOptions = kind;
    state.optionsRow.textContent = '';
    state.optionsRow.hidden = false;
    const add = (label: string, onClick: () => void) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'option-btn';
      button.textContent = label;
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        onClick();
      });
      state.optionsRow.appendChild(button);
    };
    if (kind === 'copy') {
      add(this.t('result.copyAsPlain'), () => void this.copyAs('plain'));
      add(this.t('result.copyAsMarkdown'), () => void this.copyAs('markdown'));
      add(this.t('result.copyAsOneLine'), () => void this.copyAs('oneline'));
    } else if (kind === 'send') {
      if (typeof navigator.share === 'function') add(this.t('result.sendShare'), () => void this.shareText());
      add(this.t('result.sendNoteTab'), () => this.openNoteTab());
      add(this.t('result.sendEmail'), () => this.sendEmail());
      add(this.t('result.sendClipboard'), () => void this.sendToClipboard());
    } else {
      add(this.t('result.exportTxt'), () => this.exportAs('txt'));
      add(this.t('result.exportMd'), () => this.exportAs('md'));
      add(this.t('result.exportCsv'), () => this.exportAs('csv'));
      add(this.t('result.exportDocx'), () => this.exportAs('docx'));
    }
    this.markToolButtons(state);
  }

  private async copyAs(kind: 'plain' | 'markdown' | 'oneline'): Promise<void> {
    const state = this.cardState;
    if (!state) return;
    const text = extractEditableText(state.body);
    const detection = detectFormat(text);
    state.lastFormat = detection;
    const output = kind === 'plain' ? text : kind === 'markdown' ? toMarkdown(text, detection) : toOneLine(text);
    const ok = await this.copyText(output);
    if (this.cardState !== state) return;
    if (ok) this.learnCorrections(state);
    const key: MessageKey = !ok
      ? 'result.copyBlocked'
      : kind === 'plain'
        ? 'result.copiedPlain'
        : kind === 'markdown'
          ? 'result.copiedMarkdown'
          : 'result.copiedOneLine';
    state.setCopyState(ok ? 'ok' : 'warn', this.t(key));
    this.closeOptions(state);
  }

  private async shareText(): Promise<void> {
    const state = this.cardState;
    if (!state) return;
    const text = extractEditableText(state.body);
    const share = (navigator as Navigator & { share?: (data: { title?: string; text?: string }) => Promise<void> })
      .share;
    if (typeof share !== 'function') {
      state.setCopyState('warn', this.t('result.shareFailed'));
      this.closeOptions(state);
      return;
    }
    try {
      await share.call(navigator, { title: this.t('result.shareTitle'), text });
    } catch (error) {
      if ((error as { name?: string })?.name !== 'AbortError' && this.cardState === state) {
        state.setCopyState('warn', this.t('result.shareFailed'));
      }
    }
    this.closeOptions(state);
  }

  /** Open the text in a standalone browser note tab (blob URL, stays local to that tab). */
  private openNoteTab(): void {
    const state = this.cardState;
    if (!state) return;
    const text = extractEditableText(state.body);
    const html =
      `<!doctype html><html lang="${this.lang}"><head><meta charset="utf-8"><title>${escapeHtml(this.t('result.noteTitle'))}</title>` +
      '<style>body{margin:0;padding:24px;background:#f4f5f9;color:#0f172a;font:14px/1.5 system-ui,sans-serif;display:flex;flex-direction:column;gap:10px;min-height:100vh;box-sizing:border-box}' +
      'h1{font-size:16px;margin:0}p{margin:0;color:#5b6475;font-size:12.5px}' +
      'textarea{flex:1;min-height:60vh;width:100%;box-sizing:border-box;padding:14px;border-radius:12px;border:1px solid #d5dae3;background:#fff;color:#0f172a;font:13px/1.6 ui-monospace,Consolas,monospace;resize:vertical}' +
      '@media (prefers-color-scheme: dark){body{background:#0b0f17;color:#e7ebf3}p{color:#98a2b3}textarea{background:#121826;color:#e7ebf3;border-color:#2a3445}}</style></head><body>' +
      `<h1>${escapeHtml(this.t('result.noteTitle'))}</h1><p>${escapeHtml(this.t('result.noteHint'))}</p>` +
      `<textarea autofocus spellcheck="false">${escapeHtml(text)}</textarea></body></html>`;
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.target = '_blank';
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    document.documentElement.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    state.setCopyState('ok', this.t('result.noteOpened'));
    this.closeOptions(state);
  }

  /** Hand the text to the default mail app via a mailto: link. */
  private sendEmail(): void {
    const state = this.cardState;
    if (!state) return;
    let body = extractEditableText(state.body);
    if (body.length > 1800) body = `${body.slice(0, 1800)}…`;
    const href = `mailto:?subject=${encodeURIComponent(this.t('result.emailSubject'))}&body=${encodeURIComponent(body)}`;
    const anchor = document.createElement('a');
    anchor.href = href;
    anchor.style.display = 'none';
    document.documentElement.appendChild(anchor);
    anchor.click();
    anchor.remove();
    state.setCopyState('ok', this.t('result.emailOpened'));
    this.closeOptions(state);
  }

  /** Copy plain text to the system clipboard, which is what clipboard managers capture. */
  private async sendToClipboard(): Promise<void> {
    const state = this.cardState;
    if (!state) return;
    const ok = await this.copyText(extractEditableText(state.body));
    if (this.cardState !== state) return;
    if (ok) this.learnCorrections(state);
    state.setCopyState(ok ? 'ok' : 'warn', ok ? this.t('result.sentClipboard') : this.t('result.copyBlocked'));
    this.closeOptions(state);
  }

  private exportAs(kind: 'txt' | 'md' | 'csv' | 'docx'): void {
    const state = this.cardState;
    if (!state) return;
    try {
      const text = extractEditableText(state.body);
      const detection = detectFormat(text);
      state.lastFormat = detection;
      const base = `quickocr-${timestamp()}`;
      let blob: Blob;
      let filename: string;
      if (kind === 'txt') {
        blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
        filename = `${base}.txt`;
      } else if (kind === 'md') {
        blob = new Blob([toMarkdown(text, detection)], { type: 'text/markdown;charset=utf-8' });
        filename = `${base}.md`;
      } else if (kind === 'csv') {
        blob = new Blob([toCsv(text, detection)], { type: 'text/csv;charset=utf-8' });
        filename = `${base}.csv`;
      } else {
        const bytes = buildDocx(text);
        const buffer = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(buffer).set(bytes);
        blob = new Blob([buffer], { type: DOCX_MIME });
        filename = `${base}.docx`;
      }
      downloadBlob(blob, filename);
      state.setCopyState('ok', this.t('result.exported', { filename }));
      this.learnCorrections(state);
    } catch {
      state.setCopyState('warn', this.t('result.exportFailed'));
    }
    this.closeOptions(state);
  }

  // ---- result card: translation (explicit opt-in only) --------------------------------

  private languageDisplayName(language: { tag: string; englishName: string }): string {
    try {
      const names = new Intl.DisplayNames([this.lang], { type: 'language' });
      return names.of(language.tag) ?? language.englishName;
    } catch {
      return language.englishName;
    }
  }

  private translationLanguageName(code: string): string {
    const language = TRANSLATION_LANGUAGES.find((entry) => entry.code === code);
    return language ? this.languageDisplayName(language) : code;
  }

  private openSponsor(): void {
    void chrome.runtime
      .sendMessage({ type: MSG.openSponsor, target: TARGET.serviceWorker })
      .catch(() => undefined);
  }

  private showTranslateOptInNotice(state: ResultCardState): void {
    state.translateNotice.textContent = '';
    const text = document.createElement('span');
    text.textContent = this.t('result.translateOptInNotice');
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'btn btn-soft btn-tool';
    open.textContent = this.t('result.openSettings');
    open.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void chrome.runtime
        .sendMessage({ type: MSG.openSettings, target: TARGET.serviceWorker })
        .catch(() => undefined);
    });
    state.translateNotice.appendChild(text);
    state.translateNotice.appendChild(open);
    state.translateNotice.hidden = false;
  }

  private async translateCard(): Promise<void> {
    const state = this.cardState;
    if (!state) return;
    const text = (extractEditableText(state.body)).trim();
    state.translateNotice.hidden = true;
    if (!text) {
      state.setCopyState('warn', this.t('result.translateEmpty'));
      return;
    }
    const target = state.translateSelect.value;
    this.translationTarget = target;
    void chrome.storage.local.set({ [TRANSLATION_TARGET_KEY]: target }).catch(() => undefined);
    state.translateBtn.disabled = true;
    state.translateBtn.textContent = this.t('result.translating');
    try {
      const response = (await chrome.runtime.sendMessage({
        type: MSG.translate,
        target: TARGET.serviceWorker,
        text,
        targetLang: target,
      })) as { ok?: boolean; code?: string; result?: { text?: string }; error?: string } | undefined;
      if (this.cardState !== state) return;
      if (!response) throw new Error('No response');
      if (response.ok === false) {
        if (response.code === 'opt-in-required') {
          this.showTranslateOptInNotice(state);
          return;
        }
        throw new Error(response.error || 'Translation failed');
      }
      const translated = (response.result?.text ?? '').trim();
      state.translationTitle.textContent = this.t('result.translationTitle', {
        language: this.translationLanguageName(target),
      });
      state.translationText.textContent = translated;
      state.translationPanel.dataset.target = target;
      state.translationPanel.hidden = false;
    } catch (error) {
      if (this.cardState !== state) return;
      state.setCopyState(
        'warn',
        this.t('result.translateFailed', { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      if (this.cardState === state) {
        state.translateBtn.disabled = false;
        state.translateBtn.textContent = this.t('result.translate');
      }
    }
  }

  private async copyTranslation(): Promise<void> {
    const state = this.cardState;
    if (!state) return;
    const ok = await this.copyText(state.translationText.textContent ?? '');
    if (this.cardState !== state) return;
    state.setCopyState(ok ? 'ok' : 'warn', ok ? this.t('result.translationCopied') : this.t('result.copyBlocked'));
  }

  private useTranslation(): void {
    const state = this.cardState;
    if (!state) return;
    const translated = (state.translationText.textContent ?? '').trim();
    if (!translated) return;
    this.clearLearnTimer(state);
    state.translationPanel.hidden = true;
    state.body.textContent = translated;
    state.lastEditAt = 0;
    state.baselineTokens = tokenizeWords(translated);
    this.recordEdit(state);
  }

  // ---- result card: batch re-read -----------------------------------------------------

  private async reRead(profile: DocumentProfile, language: string): Promise<void> {
    if (this.phase === 'busy' || !this.lastCapture) return;
    const capture = this.lastCapture;
    const card = this.result;
    const job = (this.jobId += 1);
    this.phase = 'busy';
    this.rereadFromCard = true;
    this.stage.classList.add('is-busy');
    this.hideLoupe();
    this.hideToastNow();
    if (card) card.classList.add('busy');
    if (this.cardState?.rereadBtn) {
      this.cardState.rereadBtn.disabled = true;
      this.cardState.rereadBtn.textContent = this.t('result.rereadBusy');
    }
    this.updateChrome();
    const total = capture.crops.length;
    this.setProgress(this.t('overlay.progress.reading'), 0.04);
    try {
      const overrides: Partial<RecognitionPrefs> = { documentProfile: profile, language };
      const results: OCRResult[] = [];
      for (let i = 0; i < total; i += 1) {
        if (job !== this.jobId) return;
        const result = await this.recognise(
          capture.crops[i],
          job,
          total > 1 ? { index: i + 1, total } : undefined,
          overrides,
        );
        if (job !== this.jobId) return;
        results.push(result);
      }
      const combined = await combineResults(results, capture.crops);
      if (job !== this.jobId) return;
      const wasPinned = this.pinned;
      this.rereadFromCard = false;
      this.lastCapture = { ...capture, profile, language };
      if (!combined.text.trim()) {
        this.phase = 'result';
        this.stage.classList.remove('is-busy');
        this.showProgress(false);
        if (card) card.classList.remove('busy');
        if (this.cardState?.rereadBtn) {
          this.cardState.rereadBtn.disabled = false;
          this.cardState.rereadBtn.textContent = this.t('result.rereadButton');
        }
        this.say('warn', this.t('overlay.toast.noText'));
        return;
      }
      this.showResult(combined);
      if (wasPinned) this.togglePin(true, true);
    } catch (error) {
      if (job !== this.jobId) return;
      this.rereadFromCard = false;
      this.phase = 'result';
      this.stage.classList.remove('is-busy');
      this.showProgress(false);
      if (card) card.classList.remove('busy');
      if (this.cardState?.rereadBtn) {
        this.cardState.rereadBtn.disabled = false;
        this.cardState.rereadBtn.textContent = this.t('result.rereadButton');
      }
      this.say('error', this.friendlyError(error));
    }
  }

  // ---- history of recent reads --------------------------------------------------------

  private async addHistoryEntry(text: string, confidence: number): Promise<void> {
    // Local-only history is opt-in; off by default.
    if (!this.prefs.historyEnabled) return;
    const clean = text.trim();
    if (!clean) return;
    const entry: HistoryEntry = {
      id: newId(),
      text: clean.slice(0, 20000),
      confidence: Math.round(confidence),
      timestamp: Date.now(),
    };
    this.historyEntries = [entry, ...this.historyEntries].slice(0, MAX_HISTORY);
    try {
      await chrome.storage.local.set({ [HISTORY_KEY]: this.historyEntries });
    } catch {
      /* history is a convenience; storage failure must not break the card */
    }
    this.updateHistoryChip();
    this.renderHistoryPanel();
  }

  private updateHistoryChip(): void {
    if (!this.historyChip) return;
    const count = this.historyEntries.length;
    this.historyChip.textContent = count > 0 ? this.t('history.buttonCount', { count }) : this.t('history.button');
    this.historyChip.title = this.t('history.title');
    this.historyChip.setAttribute('aria-expanded', String(this.historyPanel?.classList.contains('visible') ?? false));
  }

  private toggleHistory(force?: boolean): void {
    if (!this.historyPanel) return;
    // Opening requires history to be enabled; closing is always allowed.
    if (!this.prefs.historyEnabled && force !== false) return;
    const open = force ?? !this.historyPanel.classList.contains('visible');
    this.historyPanel.classList.toggle('visible', open);
    if (open) {
      this.renderHistoryPanel();
      // Raise above the result card if both are open.
      this.shadow?.appendChild(this.historyPanel);
    }
    this.updateHistoryChip();
  }

  private renderHistoryPanel(): void {
    if (!this.historyList) return;
    this.historyTitle.textContent = this.t('history.title');
    this.historyClearBtn.textContent = this.t('history.clear');
    this.historyClearBtn.hidden = this.historyEntries.length === 0;
    this.historyList.textContent = '';
    // Hidden panels keep no buttons in the DOM, so their text cannot collide
    // with lookups for visible card buttons (and screen readers skip them).
    if (!this.historyPanel.classList.contains('visible')) return;
    if (!this.historyEntries.length) {
      this.historyList.appendChild(el('div', 'history-empty', this.t('history.empty')));
      return;
    }
    for (const entry of this.historyEntries) {
      const item = el('div', 'history-item');
      item.dataset.historyId = entry.id;
      const collapsed = entry.text.replace(/\s+/g, ' ').trim();
      item.appendChild(el('div', 'history-text', collapsed.slice(0, 180)));
      const foot = el('div', 'history-item-foot');
      const words = wordCount(entry.text);
      const wordsText = this.t(words === 1 ? 'result.wordsOne' : 'result.wordsOther', { count: words });
      const metaText = this.t('history.meta', {
        words: wordsText,
        confidence: entry.confidence,
        time: formatRelativeTime(entry.timestamp, this.lang, this.t),
      });
      const meta = el('span', 'history-meta', metaText);
      meta.title = metaText;
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'history-copy';
      copyBtn.textContent = this.t('history.copy');
      copyBtn.title = this.t('history.copyTitle');
      copyBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        void this.copyHistoryEntry(entry);
      });
      foot.appendChild(meta);
      foot.appendChild(copyBtn);
      item.appendChild(foot);
      this.historyList.appendChild(item);
    }
  }

  private async copyHistoryEntry(entry: HistoryEntry): Promise<void> {
    const ok = await this.copyText(entry.text);
    if (!ok) {
      this.say('warn', this.t('overlay.toast.copyBlocked'));
      return;
    }
    const collapsed = entry.text.replace(/\s+/g, ' ').trim();
    const preview = `${collapsed.slice(0, 32)}${collapsed.length > 32 ? '…' : ''}`;
    this.say('ok', this.t('history.copied', { preview }));
  }

  private async clearHistory(): Promise<void> {
    this.historyEntries = [];
    try {
      await chrome.storage.local.remove(HISTORY_KEY);
    } catch {
      /* ignore */
    }
    this.renderHistoryPanel();
    this.updateHistoryChip();
    this.say('info', this.t('history.cleared'));
  }

  private hideToastNow(): void {
    this.clearToastTimer();
    this.toast.classList.remove('visible');
  }

  // ---- pre-capture enhancement hint ---------------------------------------------------

  private clearEnhanceHint(): void {
    this.enhanceToken += 1;
    if (this.enhanceText === null) return;
    this.enhanceText = null;
    if (this.rect) this.render();
  }

  /** Predict how the crop will be enhanced (upscale, invert, sharpen, contrast…). */
  private async refreshEnhanceHint(rect: Rect): Promise<void> {
    const token = (this.enhanceToken += 1);
    const img = this.loupeImage;
    if (!img || rect.width < MIN_SELECTION || rect.height < MIN_SELECTION) {
      if (token === this.enhanceToken) {
        this.enhanceText = null;
        this.render();
      }
      return;
    }
    try {
      const scaleX = img.naturalWidth / Math.max(1, window.innerWidth);
      const scaleY = img.naturalHeight / Math.max(1, window.innerHeight);
      const sx = clamp(Math.round(rect.x * scaleX), 0, Math.max(0, img.naturalWidth - 1));
      const sy = clamp(Math.round(rect.y * scaleY), 0, Math.max(0, img.naturalHeight - 1));
      const sw = clamp(Math.round(rect.width * scaleX), 1, img.naturalWidth - sx);
      const sh = clamp(Math.round(rect.height * scaleY), 1, img.naturalHeight - sy);
      if (sw < 3 || sh < 3) return;
      const canvas = document.createElement('canvas');
      canvas.width = sw;
      canvas.height = sh;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
      const imageData = ctx.getImageData(0, 0, sw, sh);
      const analysis = analyseImage(imageData);
      const plan = planEnhancement(analysis, this.prefs.preprocess, sw, sh);
      if (token !== this.enhanceToken) return;
      this.enhanceText = this.describeEnhancement(plan);
    } catch {
      if (token !== this.enhanceToken) return;
      this.enhanceText = null;
    }
    if (token === this.enhanceToken) this.render();
  }

  private describeEnhancement(plan: EnhancementPlan): string {
    const steps: string[] = [];
    if (plan.upscale > 1) steps.push(this.t('enhance.upscale', { factor: `${plan.upscale}×` }));
    if (plan.invert) steps.push(this.t('enhance.invert'));
    if (plan.sharpen) steps.push(this.t('enhance.sharpen'));
    if (plan.contrast) steps.push(this.t('enhance.contrast'));
    if (plan.binarize) steps.push(this.t('enhance.binarize'));
    if (!steps.length && plan.grayscale) steps.push(this.t('enhance.grayscale'));
    return steps.length ? this.t('enhance.willEnhance', { steps: steps.join(' · ') }) : this.t('enhance.none');
  }

  private makeDraggable(card: HTMLElement, handle: HTMLElement): void {
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      if ((event.target as HTMLElement).closest('button')) return;
      event.preventDefault();
      const box = card.getBoundingClientRect();
      card.style.left = `${box.left}px`;
      card.style.top = `${box.top}px`;
      card.style.right = 'auto';
      card.style.bottom = 'auto';
      const startX = event.clientX;
      const startY = event.clientY;
      const originLeft = box.left;
      const originTop = box.top;

      const move = (e: PointerEvent) => {
        const vp = this.viewport();
        card.style.left = `${clamp(originLeft + e.clientX - startX, 0, vp.width - card.offsetWidth)}px`;
        card.style.top = `${clamp(originTop + e.clientY - startY, 0, vp.height - card.offsetHeight)}px`;
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
  }

  // ---- clipboard / feedback ------------------------------------------------------------

  /** Returns whether the text reached the clipboard. Callers decide what to tell the user. */
  private async copyText(text: string): Promise<boolean> {
    if (!text.trim()) return false;
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fall through to the legacy path */
    }
    // Legacy path: works inside a user gesture when the async API is refused.
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      this.shadow?.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }

  /** Returns whether the image reached the clipboard. */
  private async copyImage(dataUrl: string | undefined): Promise<boolean> {
    if (!dataUrl) return false;
    try {
      // Decode locally rather than fetch(): a strict page CSP can block data: fetches.
      const blob = dataUrlToBlob(dataUrl);
      // PNG is the only image type the async clipboard accepts reliably.
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      return true;
    } catch {
      return false;
    }
  }

  private say(tone: Tone, message: string): void {
    if (!this.toast) return;
    this.toast.textContent = message;
    this.toast.dataset.tone = tone;
    this.toast.classList.add('visible');
    this.clearToastTimer();
    const ms = tone === 'error' ? 4800 : 2600;
    this.toastTimer = setTimeout(() => this.toast.classList.remove('visible'), ms);
  }

  private clearToastTimer(): void {
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = null;
  }

  // ---- helpers -----------------------------------------------------------------------

  private viewport(): { width: number; height: number } {
    const root = document.documentElement;
    return {
      width: root?.clientWidth || window.innerWidth,
      height: root?.clientHeight || window.innerHeight,
    };
  }

  private friendlyError(error: unknown): string {
    const text = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    if (!text) return this.t('overlay.error.generic');
    if (/Extension context invalidated|Receiving end does not exist|context.*invalidated/i.test(text)) {
      // Happens after the extension is updated or reloaded while the page stays open.
      return this.t('overlay.error.contextInvalidated');
    }
    if (/language pack is not installed/i.test(text)) {
      const code = /The ([a-z_]+) language pack/i.exec(text)?.[1] ?? '';
      return this.t('overlay.error.languageMissing', { language: ocrLanguageName(code, this.lang) });
    }
    if (/Could not decode the screenshot/i.test(text)) return this.t('overlay.error.decodeScreenshot');
    if (/Selection is too small to read/i.test(text)) return this.t('overlay.error.tooSmallToRead');
    if (/Could not prepare the full page/i.test(text)) return this.t('overlay.error.preparePage');
    if (/Could not prepare the selection/i.test(text)) return this.t('overlay.error.prepareSelection');
    if (/Recognition timed out/i.test(text)) return this.t('overlay.error.timeout');
    return text;
  }

  private button(label: string, className: string, onClick: () => void, title?: string): HTMLButtonElement {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = className;
    b.textContent = label;
    if (title) {
      b.title = title;
      b.setAttribute('aria-label', title);
    }
    b.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      onClick();
    });
    return b;
  }
}

// ---------------------------------------------------------------------------
// localization lookup tables with engine-produced English identifiers
// ---------------------------------------------------------------------------

const STATUS_KEYS: Record<string, MessageKey> = {
  'preparing capture': 'status.preparingCapture',
  'measuring image quality': 'status.measuring',
  'enhancing image': 'status.enhancing',
  'testing recognition settings': 'status.testing',
  'reading text': 'status.reading',
  'rebuilding layout': 'status.layout',
  done: 'status.done',
  'text ready': 'status.textReady',
  'loading ocr engine': 'status.loadingEngine',
  'loading tesseract core': 'status.tesseractLoadingCore',
  'initializing tesseract': 'status.tesseractInitializing',
  'loading language traineddata': 'status.tesseractLoadingLanguage',
  'initializing api': 'status.tesseractInitializingApi',
  'recognizing text': 'status.tesseractRecognizing',
};

const WARNING_KEYS: Record<string, MessageKey> = {
  'No clear text lines found in the selection': 'warning.noTextLines',
  'Captured area looks blurry': 'warning.blurry',
  'Very small text - upscaling applied': 'warning.verySmallText',
  'Small text - upscaling helps': 'warning.smallText',
  'Low contrast - contrast stretch applied': 'warning.lowContrast',
  'Unusual amount of ink in the selection': 'warning.unusualInk',
  'Light text on dark background detected': 'warning.lightOnDark',
};

function localizeWarning(t: Translator, warning: string): string {
  const key = WARNING_KEYS[warning];
  return key ? t(key) : warning;
}

// ---------------------------------------------------------------------------
// combining multi-area results
// ---------------------------------------------------------------------------

async function combineResults(results: OCRResult[], crops: string[]): Promise<OCRResult> {
  const nonEmpty = results.filter((r) => r.text.trim());
  const first = results[0];
  if (!nonEmpty.length || !first) {
    const quality: QualityReport = {
      width: 0,
      height: 0,
      sharpnessScore: 0,
      estimatedTextHeight: 0,
      contrastRange: 0,
      inkRatio: 0,
      inverted: false,
      captureQuality: 0,
      warnings: [],
      meanConfidence: 0,
      highConfidenceRatio: 0,
      passes: 0,
      bestVariant: 'multi',
      psm: '',
      needsReview: false,
      durationMs: 0,
    };
    return { text: '', confidence: 0, quality, areaCount: results.length };
  }
  const text = nonEmpty.map((r) => r.text.trim()).join('\n\n');
  let weightSum = 0;
  let confSum = 0;
  let highSum = 0;
  let passes = 0;
  let durationMs = 0;
  let engineLoadMs = 0;
  let engineFirstLoadMs = 0;
  const warnings: string[] = [];
  const seenWarnings = new Set<string>();
  for (const r of results) {
    const weight = Math.max(1, r.text.trim().length);
    weightSum += weight;
    confSum += r.confidence * weight;
    highSum += r.quality.highConfidenceRatio * weight;
    passes += r.quality.passes;
    durationMs += r.quality.durationMs;
    if (typeof r.engineLoadMs === 'number') engineLoadMs += r.engineLoadMs;
    if (typeof r.engineFirstLoadMs === 'number') engineFirstLoadMs = Math.max(engineFirstLoadMs, r.engineFirstLoadMs);
    for (const warning of r.quality.warnings) {
      if (!seenWarnings.has(warning)) {
        seenWarnings.add(warning);
        warnings.push(warning);
      }
    }
  }
  const confidence = confSum / weightSum;
  const quality: QualityReport = {
    ...first.quality,
    warnings,
    meanConfidence: confidence,
    highConfidenceRatio: highSum / weightSum,
    passes,
    needsReview: results.some((r) => r.quality.needsReview),
    durationMs,
  };
  let previewDataUrl: string | undefined;
  try {
    previewDataUrl = await combinePreviews(crops);
  } catch {
    previewDataUrl = first.previewDataUrl;
  }
  // Word confidences follow the same token order as the joined text.
  const wordConfidences: number[] = [];
  for (const r of nonEmpty) {
    const tokens = r.text.trim().match(/\S+/g) ?? [];
    const confidences = r.wordConfidences;
    for (let i = 0; i < tokens.length; i += 1) {
      const value = confidences && i < confidences.length && typeof confidences[i] === 'number' ? confidences[i] : -1;
      wordConfidences.push(value);
    }
  }
  return {
    text,
    confidence,
    quality,
    previewDataUrl,
    areaCount: results.length,
    wordConfidences: wordConfidences.length ? wordConfidences : undefined,
    ...(engineLoadMs > 0 ? { engineLoadMs } : {}),
    ...(engineFirstLoadMs > 0 ? { engineFirstLoadMs } : {}),
  };
}

/** Stack the cropped area images into one preview for the result card's "Image" button. */
async function combinePreviews(crops: string[]): Promise<string | undefined> {
  if (!crops.length) return undefined;
  const images: HTMLImageElement[] = [];
  for (const crop of crops) images.push(await loadImage(crop));
  const maxWidth = 520;
  const gap = 8;
  const widest = Math.max(...images.map((img) => img.naturalWidth), 1);
  let targetWidth = Math.min(maxWidth, widest);
  let heights = images.map((img) => Math.max(1, Math.round((img.naturalHeight * targetWidth) / Math.max(1, img.naturalWidth))));
  let totalHeight = heights.reduce((a, b) => a + b, 0) + gap * Math.max(0, images.length - 1);
  const maxHeight = 1600;
  if (totalHeight > maxHeight) {
    const scale = maxHeight / totalHeight;
    targetWidth = Math.max(1, Math.round(targetWidth * scale));
    heights = images.map((img) => Math.max(1, Math.round((img.naturalHeight * targetWidth) / Math.max(1, img.naturalWidth))));
    totalHeight = heights.reduce((a, b) => a + b, 0) + gap * Math.max(0, images.length - 1);
  }
  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = Math.max(1, totalHeight);
  const ctx = canvas.getContext('2d');
  if (!ctx) return undefined;
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  let y = 0;
  images.forEach((img, index) => {
    ctx.drawImage(img, 0, y, targetWidth, heights[index]);
    y += heights[index] + gap;
  });
  return canvas.toDataURL('image/png');
}

// ---------------------------------------------------------------------------
// full-page capture (scroll, capture, stitch)
// ---------------------------------------------------------------------------

interface HiddenElement {
  el: HTMLElement;
  value: string;
  priority: string;
}

/**
 * Hide fixed/sticky bars (headers, cookie banners, footers) while stitching, so
 * the same header is not read once per viewport. Large fixed containers (whole
 * fixed layouts) are left alone so their text is not lost.
 */
function hideRepeatedChrome(hidden: HiddenElement[]): void {
  if (!document.body) return;
  const all = document.body.querySelectorAll<HTMLElement>('*');
  const limit = Math.min(all.length, 6000);
  const viewH = window.innerHeight || 1;
  const viewW = window.innerWidth || 1;
  for (let i = 0; i < limit; i += 1) {
    const el = all[i];
    if (el.id === HOST_ID) continue;
    const style = getComputedStyle(el);
    if (style.position !== 'fixed' && style.position !== 'sticky') continue;
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    if (r.bottom <= 0 || r.top >= viewH || r.right <= 0 || r.left >= viewW) continue;
    if (r.height > viewH * 0.33) continue;
    hidden.push({ el, value: el.style.getPropertyValue('visibility'), priority: el.style.getPropertyPriority('visibility') });
    el.style.setProperty('visibility', 'hidden', 'important');
  }
}

/**
 * Capture the whole scrollable document and return it as one PNG data URL.
 * A page that fits in the viewport is a single capture. Longer pages are
 * scrolled viewport by viewport, each new slice is drawn onto one canvas, and
 * the original scroll position, styles and hidden elements are always restored.
 */
async function captureFullPage(capture: () => Promise<string>, isCancelled: () => boolean): Promise<string> {
  const doc = document.documentElement;
  const viewW = doc.clientWidth || window.innerWidth;
  const viewH = doc.clientHeight || window.innerHeight;
  const scrollHeight = Math.max(doc.scrollHeight, document.body?.scrollHeight ?? 0, viewH);
  if (scrollHeight <= viewH + 2) {
    // No document scrolling needed: one clean capture is the full page.
    return capture();
  }

  const prevX = window.scrollX;
  const prevY = window.scrollY;
  const body = document.body;
  const htmlBehavior = doc.style.getPropertyValue('scroll-behavior');
  const htmlPriority = doc.style.getPropertyPriority('scroll-behavior');
  const bodyBehavior = body?.style.getPropertyValue('scroll-behavior') ?? '';
  const bodyPriority = body?.style.getPropertyPriority('scroll-behavior') ?? '';
  const hidden: HiddenElement[] = [];

  doc.style.setProperty('scroll-behavior', 'auto', 'important');
  body?.style.setProperty('scroll-behavior', 'auto', 'important');

  try {
    const maxScroll = Math.max(0, scrollHeight - viewH);
    const naturalW = viewW;
    const naturalH = scrollHeight;
    // First capture decides the device-pixel scale; the canvas is sized once.
    let canvas: HTMLCanvasElement | null = null;
    let ctx: CanvasRenderingContext2D | null = null;
    let scaleX = 1;
    let scaleY = 1;
    let fit = 1;
    let covered = 0;
    let captures = 0;

    while (covered < scrollHeight - 0.5 && captures < MAX_PAGE_CAPTURES) {
      if (isCancelled()) throw new CancelledError();
      const targetY = Math.min(covered, maxScroll);
      window.scrollTo({ top: targetY, left: 0, behavior: 'instant' as ScrollBehavior });
      await nextPaint();
      await nextPaint();
      await delay(40);
      if (isCancelled()) throw new CancelledError();
      if (captures === 0) {
        // Hide fixed/sticky bars once the page is scrolled to the top, so
        // sticky headers that were scrolled out of view are hidden too.
        hideRepeatedChrome(hidden);
        await nextPaint();
        if (isCancelled()) throw new CancelledError();
      }

      const dataUrl = await capture();
      if (isCancelled()) throw new CancelledError();
      const img = await loadImage(dataUrl);

      if (!canvas) {
        scaleX = img.naturalWidth / Math.max(1, window.innerWidth);
        scaleY = img.naturalHeight / Math.max(1, window.innerHeight);
        const deviceW = naturalW * scaleX;
        const deviceH = naturalH * scaleY;
        fit = Math.min(
          1,
          MAX_CANVAS_SIDE / Math.max(1, deviceW),
          MAX_CANVAS_SIDE / Math.max(1, deviceH),
          Math.sqrt(MAX_CANVAS_AREA / Math.max(1, deviceW * deviceH)),
        );
        canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.floor(deviceW * fit));
        canvas.height = Math.max(1, Math.floor(deviceH * fit));
        ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Could not prepare the full page image for OCR.');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }

      const actualY = window.scrollY;
      const srcTopCss = Math.max(0, covered - actualY);
      const availableCss = viewH - srcTopCss;
      const takeCss = Math.min(availableCss, scrollHeight - covered);
      if (takeCss <= 0.5) break;
      const srcX = 0;
      const srcY = clamp(Math.round(srcTopCss * scaleY), 0, Math.max(0, img.naturalHeight - 1));
      const srcW = clamp(Math.round(viewW * scaleX), 1, img.naturalWidth - srcX);
      const srcH = clamp(Math.round(takeCss * scaleY), 1, img.naturalHeight - srcY);
      const destTop = Math.round(covered * scaleY * fit);
      const coveredNext = covered + takeCss;
      const destBottom = Math.round(coveredNext * scaleY * fit);
      if (!ctx || !canvas) throw new Error('Could not prepare the full page image for OCR.');
      ctx.drawImage(img, srcX, srcY, srcW, srcH, 0, destTop, canvas.width, Math.max(1, destBottom - destTop));
      covered = coveredNext;
      captures += 1;
    }

    if (isCancelled()) throw new CancelledError();
    if (!canvas) throw new Error('Could not prepare the full page image for OCR.');
    return canvas.toDataURL('image/png');
  } finally {
    // Restore scroll position, smooth scrolling and any hidden bars no matter
    // how the capture ended (success, cancel or error).
    window.scrollTo({ top: prevY, left: prevX, behavior: 'instant' as ScrollBehavior });
    if (htmlBehavior) doc.style.setProperty('scroll-behavior', htmlBehavior, htmlPriority);
    else doc.style.removeProperty('scroll-behavior');
    if (body) {
      if (bodyBehavior) body.style.setProperty('scroll-behavior', bodyBehavior, bodyPriority);
      else body.style.removeProperty('scroll-behavior');
    }
    for (let i = hidden.length - 1; i >= 0; i -= 1) {
      const h = hidden[i];
      if (h.value) h.el.style.setProperty('visibility', h.value, h.priority);
      else h.el.style.removeProperty('visibility');
    }
  }
}

// ---------------------------------------------------------------------------
// geometry & image helpers
// ---------------------------------------------------------------------------

function el(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

function insideRect(x: number, y: number, r: Rect): boolean {
  return x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height;
}

function handleAt(x: number, y: number, r: Rect): Handle | null {
  const points: Array<[Handle, number, number]> = [
    ['nw', r.x, r.y],
    ['n', r.x + r.width / 2, r.y],
    ['ne', r.x + r.width, r.y],
    ['e', r.x + r.width, r.y + r.height / 2],
    ['se', r.x + r.width, r.y + r.height],
    ['s', r.x + r.width / 2, r.y + r.height],
    ['sw', r.x, r.y + r.height],
    ['w', r.x, r.y + r.height / 2],
  ];
  for (const [name, px, py] of points) {
    if (Math.abs(px - x) <= HANDLE_HIT && Math.abs(py - y) <= HANDLE_HIT) return name;
  }
  return null;
}

function cursorFor(handle: Handle): string {
  switch (handle) {
    case 'nw':
    case 'se':
      return 'nwse-resize';
    case 'ne':
    case 'sw':
      return 'nesw-resize';
    case 'n':
    case 's':
      return 'ns-resize';
    default:
      return 'ew-resize';
  }
}

function normalise(x1: number, y1: number, x2: number, y2: number, vp: { width: number; height: number }): Rect {
  const left = clamp(Math.min(x1, x2), 0, vp.width);
  const top = clamp(Math.min(y1, y2), 0, vp.height);
  const right = clamp(Math.max(x1, x2), 0, vp.width);
  const bottom = clamp(Math.max(y1, y2), 0, vp.height);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Resize from the origin rectangle, keeping the opposite edge fixed. */
function resizeFrom(
  handle: Handle,
  o: Rect,
  dx: number,
  dy: number,
  vp: { width: number; height: number },
): Rect {
  let left = o.x;
  let right = o.x + o.width;
  let top = o.y;
  let bottom = o.y + o.height;
  if (handle.includes('w')) left = clamp(o.x + dx, 0, right - MIN_SELECTION);
  if (handle.includes('e')) right = clamp(right + dx, left + MIN_SELECTION, vp.width);
  if (handle.includes('n')) top = clamp(o.y + dy, 0, bottom - MIN_SELECTION);
  if (handle.includes('s')) bottom = clamp(bottom + dy, top + MIN_SELECTION, vp.height);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * Wait for the next painted frame. requestAnimationFrame never fires in a hidden
 * or minimised tab, which would leave the overlay stuck in "capturing" forever,
 * so a short timer is the fallback.
 */
function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 120);
    requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function wordCount(text: string): number {
  const words = text.trim().match(/\S+/g);
  return words ? words.length : 0;
}

// ---- result card edit helpers --------------------------------------------------

const BLOCK_TAGS = new Set([
  'DIV',
  'P',
  'LI',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'BLOCKQUOTE',
  'PRE',
  'TR',
  'SECTION',
  'ARTICLE',
]);

/**
 * Plain text of the contenteditable result body.
 *
 * Browsers represent Enter/newlines with <div>/<br> elements in contenteditable
 * boxes; this flattens them back to '\n' so copy, counts, export, translation
 * and corrections all see the same plain text.
 */
function extractEditableText(root: Node | null): string {
  if (!root) return '';
  let out = '';
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.nodeValue ?? '';
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as HTMLElement;
    const tag = element.tagName;
    if (tag === 'BR') {
      out += '\n';
      return;
    }
    if (BLOCK_TAGS.has(tag)) {
      if (out.length > 0 && !out.endsWith('\n')) out += '\n';
      const children = element.childNodes;
      if (children.length === 1 && children[0].nodeName === 'BR') {
        if (!out.length) out = '\n';
        return;
      }
      if (children.length === 0) {
        if (!out.length) out = '\n';
        return;
      }
      for (let i = 0; i < children.length; i += 1) walk(children[i]);
      return;
    }
    for (let i = 0; i < element.childNodes.length; i += 1) walk(element.childNodes[i]);
  };
  for (let i = 0; i < root.childNodes.length; i += 1) walk(root.childNodes[i]);
  return out.replace(/\n$/, '');
}

function captureEditSnapshot(root: HTMLElement): EditSnapshot {
  // Caret restoration is best-effort: undo/redo puts the caret at the end.
  const length = extractEditableText(root).length;
  return { html: root.innerHTML, start: length, end: length };
}

function setCaretOffsets(root: HTMLElement, start: number, end: number): void {
  const selection = window.getSelection();
  if (!selection) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let position = 0;
  let startSet = false;
  let endSet = false;
  let startNode: Node = root;
  let startOffset = 0;
  let endNode: Node = root;
  let endOffset = 0;
  let lastNode: Node | null = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    lastNode = node;
    const text = node.nodeValue ?? '';
    if (!startSet && start <= position + text.length) {
      startNode = node;
      startOffset = Math.max(0, start - position);
      startSet = true;
    }
    if (startSet && !endSet && end <= position + text.length) {
      endNode = node;
      endOffset = Math.max(0, end - position);
      endSet = true;
      break;
    }
    position += text.length;
  }
  if (!startSet) {
    startNode = lastNode ?? root;
    startOffset = lastNode ? (lastNode.nodeValue ?? '').length : 0;
  }
  if (!endSet) {
    endNode = startNode;
    endOffset = startOffset;
  }
  try {
    const range = document.createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    selection.removeAllRanges();
    selection.addRange(range);
  } catch {
    /* selection could not be restored; the text itself is still intact */
  }
}

// ---- word corrections ------------------------------------------------------------

const WORD_TOKEN = /[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu;

function tokenizeWords(text: string): string[] {
  return text.match(WORD_TOKEN) ?? [];
}

/** Replace whole words using learned corrections, keeping surrounding punctuation. */
function applyWordCorrections(text: string, corrections: Record<string, string>): { text: string; applied: number } {
  if (!Object.keys(corrections).length) return { text, applied: 0 };
  let applied = 0;
  const output = text.replace(WORD_TOKEN, (match) => {
    const replacement = corrections[match];
    if (replacement !== undefined && replacement !== match) {
      applied += 1;
      return replacement;
    }
    return match;
  });
  return { text: output, applied };
}

/**
 * Word-level diff (LCS) between two token streams. Only runs where the same
 * number of words changed on both sides are paired, so single-word corrections
 * are learned while inserted/deleted sentences are ignored.
 */
function diffWordCorrections(before: string[], after: string[]): Array<[string, string]> {
  const n = before.length;
  const m = after.length;
  if (!n || !m) return [];
  const pairs: Array<[string, string]> = [];
  if (n * m > 250000) {
    if (n === m) {
      for (let i = 0; i < n; i += 1) if (before[i] !== after[i]) pairs.push([before[i], after[i]]);
    }
    return pairs.slice(0, 40);
  }
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = before[i] === after[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  let runBefore: string[] = [];
  let runAfter: string[] = [];
  const flush = () => {
    if (runBefore.length && runBefore.length === runAfter.length) {
      for (let k = 0; k < runBefore.length; k += 1) {
        if (runBefore[k] !== runAfter[k]) pairs.push([runBefore[k], runAfter[k]]);
      }
    }
    runBefore = [];
    runAfter = [];
  };
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      flush();
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      runBefore.push(before[i]);
      i += 1;
    } else {
      runAfter.push(after[j]);
      j += 1;
    }
  }
  while (i < n) {
    runBefore.push(before[i]);
    i += 1;
  }
  while (j < m) {
    runAfter.push(after[j]);
    j += 1;
  }
  flush();
  return pairs.slice(0, 40);
}

function formatRelativeTime(timestamp: number, lang: UiLanguageCode, t: Translator): string {
  const diffMs = Math.max(0, Date.now() - timestamp);
  try {
    if (diffMs < 60_000) return t('history.justNow');
    const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' });
    const minutes = Math.round(diffMs / 60_000);
    if (minutes < 60) return rtf.format(-Math.max(1, minutes), 'minute');
    const hours = Math.round(diffMs / 3_600_000);
    if (hours < 24) return rtf.format(-hours, 'hour');
    return new Date(timestamp).toLocaleString(lang, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return new Date(timestamp).toLocaleTimeString();
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Decode a PNG data URL without fetch(), which strict page CSPs can block. */
function dataUrlToBlob(dataUrl: string): Blob {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) throw new Error('Malformed image data');
  const header = dataUrl.slice(0, comma);
  const type = /^data:([^;]+)/.exec(header)?.[1] ?? 'image/png';
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Request id that does not depend on crypto.randomUUID (missing on http pages). */
function newId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('') + Date.now().toString(36);
}

function selectAll(node: HTMLElement): void {
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(node);
  selection.removeAllRanges();
  selection.addRange(range);
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Could not decode the screenshot.'));
    image.src = dataUrl;
  });
}

/**
 * Crop the screenshot to the selection.
 *
 * The screenshot covers the whole visible viewport in device pixels, so the
 * scale is derived from the real bitmap size rather than devicePixelRatio. That
 * keeps the crop exact at any zoom level and display scale.
 */
async function cropSelection(dataUrl: string, rect: Rect): Promise<string> {
  const image = await loadImage(dataUrl);
  const scaleX = image.naturalWidth / Math.max(1, window.innerWidth);
  const scaleY = image.naturalHeight / Math.max(1, window.innerHeight);

  let sx = Math.round(rect.x * scaleX);
  let sy = Math.round(rect.y * scaleY);
  let sw = Math.round(rect.width * scaleX);
  let sh = Math.round(rect.height * scaleY);

  sx = clamp(sx, 0, Math.max(0, image.naturalWidth - 1));
  sy = clamp(sy, 0, Math.max(0, image.naturalHeight - 1));
  sw = clamp(sw, 1, image.naturalWidth - sx);
  sh = clamp(sh, 1, image.naturalHeight - sy);
  if (sw < 3 || sh < 3) throw new Error('Selection is too small to read.');

  const canvas = document.createElement('canvas');
  canvas.width = sw;
  canvas.height = sh;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not prepare the selection.');
  ctx.drawImage(image, sx, sy, sw, sh, 0, 0, sw, sh);
  return canvas.toDataURL('image/png');
}

function timestamp(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.documentElement.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

// ---------------------------------------------------------------------------
// bootstrap
// ---------------------------------------------------------------------------

// One overlay per page. Re-injecting the script (toolbar click, shortcut, menu)
// re-opens the same instance instead of stacking a second copy. The service
// worker can leave a pending action so the very first open starts directly in
// multi-area, full-window or full-page mode.
const scope = window as unknown as QuickOcrScope;
if (!scope.__QUICKOCR_INSTANCE__) {
  scope.__QUICKOCR_INSTANCE__ = new SelectionOverlay();
}
const overlay = scope.__QUICKOCR_INSTANCE__;
const pendingAction = scope.__QUICKOCR_PENDING_ACTION__;
scope.__QUICKOCR_PENDING_ACTION__ = undefined;
if (pendingAction?.kind === 'capture') {
  overlay.open({ capture: pendingAction.mode });
} else if (pendingAction?.kind === 'select') {
  overlay.open({ multi: Boolean(pendingAction.multi) });
} else {
  overlay.open();
}
