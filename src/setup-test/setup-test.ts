/**
 * "Test my setup" page.
 *
 * Draws sample images locally (English, German, Hindi), sends them through the
 * real OCR pipeline (service worker -> offscreen Tesseract) and reports what
 * works: engine warm-up & first-load time, built-in OCR models, the selected
 * language, clipboard, local storage and the overlay/shortcut registration.
 */

import { DEFAULT_PREPROCESS, normalizePrefs, type RecognitionPrefs } from '../lib/types';
import { MSG, TARGET } from '../lib/protocol';
import {
  createTranslator,
  type MessageKey,
  type Translator,
  type UiLanguageCode,
} from '../lib/i18n';
import {
  BUNDLED_LANGUAGES,
  isBundledLanguage,
  ocrLanguageName,
} from '../lib/languages';

type CheckStatus = 'pass' | 'warn' | 'fail';

interface CheckResult {
  id: string;
  status: CheckStatus;
  title: string;
  detail: string;
}

interface EngineStatusPayload {
  engine?: {
    ready?: boolean;
    language?: string;
    firstLoadMs?: number | null;
    lastLoadMs?: number | null;
    loads?: number;
  };
  warmup?: { status?: string; language?: string; durationMs?: number; error?: string };
  cachedLanguages?: string[];
  bundledLanguages?: string[];
}

const STORAGE_KEY = 'ocrSettings';
const SAMPLE_CODES = ['eng', 'deu', 'hin'] as const;
type SampleCode = (typeof SAMPLE_CODES)[number];

const SAMPLES: Record<SampleCode, { text: string; expected: string; font: string }> = {
  eng: { text: 'QuickOCR setup test 123', expected: 'QuickOCR setup test 123', font: '700 46px Arial, sans-serif' },
  deu: { text: 'Guten Morgen Berlin', expected: 'Guten Morgen Berlin', font: '700 46px Arial, sans-serif' },
  hin: { text: 'नमस्ते भारत', expected: 'नमस्ते भारत', font: '700 44px "Nirmala UI", "Noto Sans Devanagari", sans-serif' },
};

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

const ui = {
  summary: el<HTMLDivElement>('summary'),
  summaryText: el<HTMLSpanElement>('summaryText'),
  checks: el<HTMLDivElement>('checks'),
  runBtn: el<HTMLButtonElement>('runBtn'),
};

const initial = createTranslator('auto', typeof navigator !== 'undefined' ? navigator.language : 'en');
let uiLang: UiLanguageCode = initial.lang;
let t: Translator = initial.t;
let running = false;

function applyI18n(): void {
  document.documentElement.lang = uiLang;
  document.title = t('setup.docTitle');
  document.querySelectorAll<HTMLElement>('[data-i18n]').forEach((node) => {
    const key = node.dataset.i18n as MessageKey | undefined;
    if (key) node.textContent = t(key);
  });
  ui.summaryText.textContent = running
    ? t('setup.summaryRunning')
    : ui.summary.dataset.state === 'pass'
      ? t('setup.summaryPass')
      : ui.summary.dataset.state === 'warn'
        ? t('setup.summaryWarn')
        : t('setup.summaryRunning');
}

async function loadPrefs(): Promise<RecognitionPrefs> {
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    return normalizePrefs(stored?.[STORAGE_KEY] as Partial<RecognitionPrefs> | undefined);
  } catch {
    return normalizePrefs({});
  }
}

async function send<T>(message: Record<string, unknown>): Promise<T | undefined> {
  try {
    return (await chrome.runtime.sendMessage({ ...message, target: TARGET.serviceWorker })) as T | undefined;
  } catch {
    return undefined;
  }
}

function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function similarity(got: string, expected: string): number {
  const a = normalise(got);
  const b = normalise(expected);
  if (!b) return 0;
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i += 1) {
    const cur = [i];
    for (let j = 1; j <= n; j += 1) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return Math.max(0, 1 - prev[n] / Math.max(m, n));
}

function makeSampleImage(sample: { text: string; font: string }): string {
  const canvas = document.createElement('canvas');
  canvas.width = 880;
  canvas.height = 140;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas is not available');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#111111';
  ctx.textBaseline = 'middle';
  ctx.font = sample.font;
  ctx.fillText(sample.text, 36, 72);
  return canvas.toDataURL('image/png');
}

function setSummary(state: 'running' | 'pass' | 'warn'): void {
  ui.summary.dataset.state = state;
  ui.summaryText.textContent =
    state === 'running' ? t('setup.summaryRunning') : state === 'pass' ? t('setup.summaryPass') : t('setup.summaryWarn');
}

function appendCheck(result: CheckResult): void {
  const item = document.createElement('div');
  item.className = `check ${result.status}`;
  item.dataset.check = result.id;
  item.dataset.status = result.status;

  const icon = document.createElement('span');
  icon.className = 'check-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = result.status === 'pass' ? '✓' : result.status === 'warn' ? '!' : '✕';

  const copy = document.createElement('div');
  copy.className = 'check-copy';
  const title = document.createElement('b');
  title.textContent = result.title;
  const detail = document.createElement('small');
  detail.textContent = result.detail;
  copy.appendChild(title);
  copy.appendChild(detail);

  const pill = document.createElement('span');
  pill.className = 'check-pill';
  pill.textContent = result.status === 'pass' ? t('setup.pass') : result.status === 'warn' ? t('setup.warn') : t('setup.fail');

  item.appendChild(icon);
  item.appendChild(copy);
  item.appendChild(pill);
  ui.checks.appendChild(item);
}

async function getStatus(): Promise<{ ok?: boolean; result?: EngineStatusPayload; error?: string } | undefined> {
  return send({ type: MSG.languageStatus });
}

async function runChecks(): Promise<void> {
  if (running) return;
  running = true;
  ui.runBtn.disabled = true;
  ui.checks.textContent = '';
  setSummary('running');

  const prefs = await loadPrefs();
  const bundle = createTranslator(prefs.uiLanguage, typeof navigator !== 'undefined' ? navigator.language : 'en');
  uiLang = bundle.lang;
  t = bundle.t;
  applyI18n();
  setSummary('running');

  const results: CheckResult[] = [];
  const add = (result: CheckResult): void => {
    results.push(result);
    appendCheck(result);
  };

  // 1. Offline processing (always local).
  add({ id: 'offline', status: 'pass', title: t('setup.check.offline'), detail: t('setup.check.offlineOk') });

  // 2. Clipboard write (try early while a click gesture, if any, is still active).
  try {
    await navigator.clipboard.writeText('QuickOCR clipboard test');
    add({ id: 'clipboard', status: 'pass', title: t('setup.check.clipboard'), detail: t('setup.check.clipboardOk') });
  } catch {
    add({ id: 'clipboard', status: 'warn', title: t('setup.check.clipboard'), detail: t('setup.check.clipboardFail') });
  }

  // 3. Local storage round trip.
  try {
    const probe = `probe-${Date.now()}`;
    await chrome.storage.local.set({ __qoSetupProbe: probe });
    const readBack = await chrome.storage.local.get('__qoSetupProbe');
    await chrome.storage.local.remove('__qoSetupProbe');
    if (readBack.__qoSetupProbe !== probe) throw new Error('Storage round trip failed');
    add({ id: 'storage', status: 'pass', title: t('setup.check.storage'), detail: t('setup.check.storageOk') });
  } catch {
    add({ id: 'storage', status: 'fail', title: t('setup.check.storage'), detail: t('setup.check.storageFail') });
  }

  // 4. Overlay bundle + registered shortcuts.
  let overlayOk = false;
  try {
    const response = await fetch(chrome.runtime.getURL('content-selection.js'));
    overlayOk = response.ok;
  } catch {
    overlayOk = false;
  }
  try {
    const commands = await chrome.commands.getAll();
    const assigned = commands
      .filter((command) => command.shortcut)
      .map((command) => command.shortcut as string);
    if (!overlayOk) {
      add({ id: 'commands', status: 'fail', title: t('setup.check.commands'), detail: t('setup.check.commandsFail') });
    } else if (assigned.length) {
      add({
        id: 'commands',
        status: 'pass',
        title: t('setup.check.commands'),
        detail: t('setup.check.commandsOk', { shortcuts: assigned.join(', ') }),
      });
    } else {
      add({
        id: 'commands',
        status: 'warn',
        title: t('setup.check.commands'),
        detail: t('setup.check.commandsNoShortcuts'),
      });
    }
  } catch {
    add({
      id: 'commands',
      status: overlayOk ? 'warn' : 'fail',
      title: t('setup.check.commands'),
      detail: overlayOk ? t('setup.check.commandsNoShortcuts') : t('setup.check.commandsFail'),
    });
  }

  // 5. Engine status before warm-up, warm-up itself, and first-load time.
  const before = await getStatus();
  const cached = before?.result?.cachedLanguages ?? [];
  const bundled = before?.result?.bundledLanguages ?? [...BUNDLED_LANGUAGES];
  const wasReady = Boolean(before?.result?.engine?.ready);

  const selectedCode = prefs.language;
  const selectedName = ocrLanguageName(selectedCode, uiLang);
  if (isBundledLanguage(selectedCode) || bundled.includes(selectedCode)) {
    add({
      id: 'language',
      status: 'pass',
      title: t('setup.check.language', { language: selectedName }),
      detail: t('setup.check.languageBuiltIn'),
    });
  } else if (cached.includes(selectedCode)) {
    add({
      id: 'language',
      status: 'pass',
      title: t('setup.check.language', { language: selectedName }),
      detail: t('setup.check.languageInstalled'),
    });
  } else {
    add({
      id: 'language',
      status: 'warn',
      title: t('setup.check.language', { language: selectedName }),
      detail: t('setup.check.languageMissing'),
    });
  }

  const selectedAvailable = isBundledLanguage(selectedCode) || bundled.includes(selectedCode) || cached.includes(selectedCode);
  const warmLanguage = selectedAvailable ? selectedCode : 'eng';
  let warmOk = false;
  let warmError = '';
  let warmSeconds = 0;
  try {
    const started = Date.now();
    const response = await send<{ ok?: boolean; error?: string }>({
      type: MSG.warmup,
      prefs: { ...prefs, language: warmLanguage },
    });
    if (!response) throw new Error('No response from the service worker');
    if (response.ok === false) throw new Error(response.error || 'Warm-up failed');
    warmSeconds = (Date.now() - started) / 1000;
    warmOk = true;
  } catch (error) {
    warmError = error instanceof Error ? error.message : String(error);
  }
  const after = await getStatus();
  const engine = after?.result?.engine ?? {};
  const firstText =
    typeof engine.firstLoadMs === 'number'
      ? (engine.firstLoadMs / 1000).toFixed(1)
      : t('setup.check.engineFirstUnknown');
  if (warmOk && engine.ready) {
    add({
      id: 'engine',
      status: 'pass',
      title: t('setup.check.engine'),
      detail: wasReady
        ? t('setup.check.engineAlready', { first: firstText })
        : t('setup.check.engineWarm', { seconds: warmSeconds.toFixed(1), first: firstText }),
    });
  } else {
    add({
      id: 'engine',
      status: 'fail',
      title: t('setup.check.engine'),
      detail: t('setup.check.engineFail', { error: warmError || 'engine not ready' }),
    });
  }

  // 6. Sample image OCR for every built-in model.
  const preprocess = { ...DEFAULT_PREPROCESS };
  for (const code of SAMPLE_CODES) {
    const sample = SAMPLES[code];
    const languageName = ocrLanguageName(code, uiLang);
    const title = t('setup.check.ocr', { language: languageName });
    try {
      const imageData = makeSampleImage(sample);
      const started = Date.now();
      const response = await send<{
        ok?: boolean;
        error?: string;
        result?: { text?: string; confidence?: number };
      }>({
        type: MSG.recognize,
        requestId: `setup-${code}-${Date.now()}`,
        imageData,
        prefs: { language: code, documentProfile: 'screenshot', layoutPreset: 'balanced', preprocess },
      });
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      if (!response) throw new Error('No response from the OCR engine');
      if (response.ok === false) throw new Error(response.error || 'Recognition failed');
      const got = (response.result?.text ?? '').trim().replace(/\s+/g, ' ');
      const confidence = Math.round(response.result?.confidence ?? 0);
      const score = similarity(got, sample.expected);
      const minimum = code === 'hin' ? 0.55 : 0.75;
      if (score >= minimum) {
        add({
          id: `ocr-${code}`,
          status: 'pass',
          title,
          detail: t('setup.check.ocrPass', { seconds, confidence, text: got.slice(0, 64) }),
        });
      } else {
        add({
          id: `ocr-${code}`,
          status: 'fail',
          title,
          detail: t('setup.check.ocrFail', { expected: sample.expected, got: got.slice(0, 64) || '—' }),
        });
      }
    } catch (error) {
      add({
        id: `ocr-${code}`,
        status: 'fail',
        title,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const needsAttention = results.some((result) => result.status !== 'pass');
  setSummary(needsAttention ? 'warn' : 'pass');
  running = false;
  ui.runBtn.disabled = false;
}

ui.runBtn.addEventListener('click', () => {
  void runChecks();
});

void runChecks();
