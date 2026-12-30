/**
 * QuickOCR service worker.
 *
 * Responsibilities:
 *   - toolbar button, context menu and keyboard-shortcut entry points
 *   - injecting the selection overlay (once per tab) and handing it the action
 *   - capturing the visible tab (the only privileged context that can)
 *   - owning the offscreen document that hosts the OCR engine
 *   - relaying settings between the settings page and the engine
 *
 * It deliberately contains no recognition code: MV3 service workers are
 * terminated aggressively and cannot host WebAssembly or workers.
 */

import { normalizePrefs, DEFAULT_PREFS, type RecognitionPrefs } from './lib/types';
import { MSG, TARGET, type CaptureMode } from './lib/protocol';
import { translate, resolveUiLanguage, type MessageKey, type Translator } from './lib/i18n';
import { findSiteRule } from './lib/siteRules';
import { SPONSOR_URL } from './lib/support';
import type { EngineStatus } from './lib/engine';

const SETTINGS_KEY = 'ocrSettings';
const ENGINE_METRICS_KEY = 'engineMetrics';

interface StoredEngineMetrics {
  firstLoadMs: number | null;
  lastLoadMs: number | null;
  loadedAt: number | null;
  loads: number;
}

/** Remember engine timings so the first-load time survives offscreen teardown. */
async function persistEngineMetrics(status: Partial<EngineStatus> | undefined | null): Promise<void> {
  if (!status || typeof status.firstLoadMs !== 'number') return;
  try {
    const metrics: StoredEngineMetrics = {
      firstLoadMs: status.firstLoadMs,
      lastLoadMs: typeof status.lastLoadMs === 'number' ? status.lastLoadMs : status.firstLoadMs,
      loadedAt: typeof status.loadedAt === 'number' ? status.loadedAt : Date.now(),
      loads: typeof status.loads === 'number' ? status.loads : 1,
    };
    await chrome.storage.local.set({ [ENGINE_METRICS_KEY]: metrics });
  } catch {
    /* metrics are informational only */
  }
}

interface StatusResponse {
  ok?: boolean;
  result?: {
    ready?: boolean;
    cachedLanguages?: string[];
    bundledLanguages?: string[];
    engine?: Partial<EngineStatus>;
    warmup?: unknown;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** Fill in first-load timings from storage when the current offscreen worker has none. */
async function withStoredEngineMetrics(response: StatusResponse | undefined): Promise<StatusResponse | undefined> {
  if (!response || !response.result) return response;
  try {
    const stored = (await chrome.storage.local.get(ENGINE_METRICS_KEY))[ENGINE_METRICS_KEY] as
      | StoredEngineMetrics
      | undefined;
    const live = (response.result.engine ?? {}) as Partial<EngineStatus>;
    if (live.firstLoadMs == null && stored && stored.firstLoadMs != null) {
      response.result.engine = {
        ...live,
        firstLoadMs: stored.firstLoadMs,
        lastLoadMs: live.lastLoadMs ?? stored.lastLoadMs,
        loadedAt: live.loadedAt ?? stored.loadedAt,
        loads: Math.max(live.loads ?? 0, stored.loads ?? 1),
      };
    }
    if (typeof live.firstLoadMs === 'number') void persistEngineMetrics(live);
  } catch {
    /* ignore storage errors */
  }
  return response;
}
const OFFSCREEN_TIMEOUT_MS = 240_000; // long enough for a cold first run
const CONTENT_SCRIPT = 'content-selection.js';
const OFFSCREEN_PATH = 'offscreen.html';

type OverlayAction = { kind: 'select'; multi?: boolean } | { kind: 'capture'; mode: CaptureMode };

const MENU_IDS = {
  selection: 'ocr-selection',
  multi: 'ocr-multi-area',
  window: 'ocr-window',
  page: 'ocr-page',
} as const;

interface RoutedMessage {
  type: string;
  target?: string;
  requestId?: string;
  imageData?: string;
  prefs?: Partial<RecognitionPrefs>;
  payload?: unknown;
  /** Progress relay from the offscreen engine. */
  tabId?: number;
  progress?: unknown;
  /** Translation requests (content script -> here, only with explicit opt-in). */
  text?: string;
  targetLang?: string;
}

const TRANSLATE_ENDPOINT = 'https://translate.googleapis.com/translate_a/single';
const TRANSLATE_TARGETS = [
  'en', 'de', 'hi', 'es', 'fr', 'it', 'pt', 'nl', 'ru', 'uk', 'tr', 'pl', 'sv', 'ar',
  'zh-CN', 'zh-TW', 'ja', 'ko',
];

class TranslateError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function splitForTranslation(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let current = '';
  for (const line of text.split('\n')) {
    const piece = current ? `\n${line}` : line;
    if (current && current.length + piece.length > limit) {
      chunks.push(current);
      current = line;
    } else {
      current += piece;
    }
    while (current.length > limit) {
      chunks.push(current.slice(0, limit));
      current = current.slice(limit);
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * Online translation. Only ever reached when the user has explicitly enabled
 * "Online translation (opt-in)" AND clicked Translate in the result card; the
 * text in the result card is sent to the translation endpoint, nothing else.
 */
async function handleTranslate(message: RoutedMessage): Promise<{ text: string; target: string }> {
  const settings = await getSettings();
  if (!settings.translationOptIn) {
    throw new TranslateError('opt-in-required', 'Online translation is not enabled in settings');
  }
  const text = (message.text ?? '').trim();
  if (!text) throw new TranslateError('empty', 'No text to translate');
  if (text.length > 20000) throw new TranslateError('too-long', 'Text is too long to translate');
  const target = String(message.targetLang ?? '');
  if (!TRANSLATE_TARGETS.includes(target)) throw new TranslateError('bad-target', 'Unsupported target language');

  const chunks = splitForTranslation(text, 1600);
  const translatedChunks: string[] = [];
  for (const chunk of chunks) {
    const url = `${TRANSLATE_ENDPOINT}?client=gtx&sl=auto&tl=${encodeURIComponent(target)}&dt=t&q=${encodeURIComponent(chunk)}`;
    let response: Response;
    try {
      response = await fetch(url);
    } catch (error) {
      throw new TranslateError('network', error instanceof Error ? error.message : 'Network error');
    }
    if (!response.ok) throw new TranslateError('http', `Translation service returned HTTP ${response.status}`);
    const data = (await response.json()) as unknown;
    const segments = Array.isArray(data) && Array.isArray(data[0]) ? (data[0] as unknown[]) : [];
    const translated = segments
      .map((segment) => (Array.isArray(segment) && typeof segment[0] === 'string' ? segment[0] : ''))
      .join('');
    translatedChunks.push(translated);
  }
  return { text: translatedChunks.join('\n'), target };
}

let offscreenCreating: Promise<void> | null = null;

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

async function getSettings(): Promise<RecognitionPrefs> {
  try {
    const result = await chrome.storage.local.get(SETTINGS_KEY);
    return normalizePrefs(result[SETTINGS_KEY] as Partial<RecognitionPrefs> | undefined);
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

async function updateSettings(patch: Partial<RecognitionPrefs>): Promise<RecognitionPrefs> {
  const current = await getSettings();
  const merged = normalizePrefs({ ...current, ...patch });
  await chrome.storage.local.set({ [SETTINGS_KEY]: merged });
  return merged;
}

function translatorFor(settings: RecognitionPrefs): Translator {
  const lang = resolveUiLanguage(settings.uiLanguage, chrome.i18n.getUILanguage());
  return (key, params) => translate(lang, key, params);
}

async function currentTranslator(): Promise<Translator> {
  return translatorFor(await getSettings());
}

// ---------------------------------------------------------------------------
// Entry points: toolbar, shortcuts, context menu
// ---------------------------------------------------------------------------

function commandToAction(command: string): OverlayAction | null {
  switch (command) {
    case 'start-selection':
      return { kind: 'select' };
    case 'capture-areas':
      return { kind: 'select', multi: true };
    case 'capture-window':
      return { kind: 'capture', mode: 'window' };
    case 'capture-page':
      return { kind: 'capture', mode: 'page' };
    default:
      return null;
  }
}

function menuToAction(menuItemId: string): OverlayAction | null {
  switch (menuItemId) {
    case MENU_IDS.selection:
      return { kind: 'select' };
    case MENU_IDS.multi:
      return { kind: 'select', multi: true };
    case MENU_IDS.window:
      return { kind: 'capture', mode: 'window' };
    case MENU_IDS.page:
      return { kind: 'capture', mode: 'page' };
    default:
      return null;
  }
}

// Serialise rebuilds so rapid setting changes cannot leave half a menu behind.
let menuRebuild: Promise<void> = Promise.resolve();

/** Rebuild the context menu and toolbar title in the current interface language. */
function rebuildContextMenus(): Promise<void> {
  menuRebuild = menuRebuild
    .then(async () => {
      const t = await currentTranslator();
      await new Promise<void>((resolve) => chrome.contextMenus.removeAll(() => resolve()));
      const contexts: [`${chrome.contextMenus.ContextType}`, ...`${chrome.contextMenus.ContextType}`[]] = [
        'page',
        'image',
        'frame',
        'selection',
      ];
      const items: Array<[string, MessageKey]> = [
        [MENU_IDS.selection, 'sw.menu.selection'],
        [MENU_IDS.multi, 'sw.menu.multi'],
        [MENU_IDS.window, 'sw.menu.window'],
        [MENU_IDS.page, 'sw.menu.page'],
      ];
      for (const [id, key] of items) {
        chrome.contextMenus.create({ id, title: t(key), contexts }, () => {
          // Reading lastError silences "duplicate id" noise during a rebuild.
          void chrome.runtime.lastError;
        });
      }
      await chrome.action.setTitle({ title: t('sw.actionTitle') }).catch(() => undefined);
    })
    .catch((error) => {
      console.warn('[QuickOCR] menu rebuild failed:', error);
    });
  return menuRebuild;
}

chrome.runtime.onInstalled.addListener((details) => {
  // Rebuild the menu on install and update so renamed/localised items never linger.
  void rebuildContextMenus();

  if (details.reason === 'install') {
    void chrome.storage.local.set({ [SETTINGS_KEY]: DEFAULT_PREFS });
    void chrome.tabs.create({ url: chrome.runtime.getURL('settings.html') });
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && changes[SETTINGS_KEY]) void rebuildContextMenus();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const action = menuToAction(String(info.menuItemId));
  if (action) void startOverlay(tab, action);
});

chrome.action.onClicked.addListener((tab) => {
  void startOverlay(tab, { kind: 'select' });
});

chrome.commands.onCommand.addListener((command) => {
  const action = commandToAction(command);
  if (!action) return;
  void chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => startOverlay(tab, action));
});

/**
 * Pages Chrome will not let an extension script. Returns the reason to show
 * the user, or null when the page can be used.
 */
function restrictedReason(url: string | undefined, t: Translator): string | null {
  // An unknown URL is not proof of a restricted page; let injection decide.
  if (!url) return null;
  if (/^file:/i.test(url)) return t('sw.error.fileAccess');
  if (/^(chrome|edge|brave|opera|vivaldi|about|devtools|chrome-extension|moz-extension|view-source|data):/i.test(url)) {
    return t('sw.error.protectedPage');
  }
  // The Chrome Web Store runs its own pages and cannot be scripted.
  if (/^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url)) {
    return t('sw.error.webStore');
  }
  return null;
}

async function startOverlay(tab: chrome.tabs.Tab | undefined, action: OverlayAction): Promise<void> {
  const tabId = tab?.id;
  if (typeof tabId !== 'number') return;

  const t = await currentTranslator();
  const reason = restrictedReason(tab?.url, t);
  if (reason) {
    // Chrome forbids injection on these pages. Say why, on the badge and in the
    // toolbar tooltip, instead of failing silently.
    await flashBadge(tabId, 'N/A', '#c62828', reason, t);
    return;
  }

  // Per-site rules: "never show the overlay" sites are refused before injection.
  const settings = await getSettings();
  if (settings.siteRules.length) {
    try {
      const hostname = tab?.url ? new URL(tab.url).hostname : '';
      const rule = findSiteRule(hostname, settings.siteRules);
      if (rule?.mode === 'disabled') {
        await flashBadge(tabId, 'Off', '#6b7280', t('sw.siteDisabled'), t);
        return;
      }
    } catch {
      /* unparseable URL: let injection decide */
    }
  }

  try {
    const alreadyLoaded = await chrome.scripting.executeScript({
      target: { tabId, allFrames: false },
      func: () =>
        Boolean((window as unknown as { __QUICKOCR_LOADED__?: boolean }).__QUICKOCR_LOADED__),
    });

    if (alreadyLoaded?.[0]?.result) {
      // The overlay survives across invocations: re-arm it instead of
      // injecting a second copy.
      const message =
        action.kind === 'capture'
          ? { type: MSG.ocrCapture, target: TARGET.content, mode: action.mode }
          : { type: MSG.ocrArm, target: TARGET.content, multi: Boolean(action.multi) };
      await chrome.tabs.sendMessage(tabId, message).catch(() => undefined);
      return;
    }

    // First injection: hand the requested action to the bootstrap script so the
    // overlay opens straight in the right mode (selection, multi-area, window
    // or full page) instead of flashing a default selection UI first.
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: false },
      func: (pending: OverlayAction) => {
        (window as unknown as { __QUICKOCR_PENDING_ACTION__?: OverlayAction }).__QUICKOCR_PENDING_ACTION__ =
          pending;
      },
      args: [action],
    });
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: false },
      files: [CONTENT_SCRIPT],
    });
  } catch (error) {
    console.warn('[QuickOCR] injection failed:', error);
    await flashBadge(tabId, '!', '#c62828', t('sw.error.injectionFailed'), t);
  }
}

/** Flash a short badge on the toolbar icon, with an explanation in its tooltip. */
async function flashBadge(
  tabId: number,
  text: string,
  color: string,
  title: string | undefined,
  t: Translator,
): Promise<void> {
  try {
    await chrome.action.setBadgeBackgroundColor({ color, tabId });
    await chrome.action.setBadgeText({ text, tabId });
    if (title) await chrome.action.setTitle({ title, tabId });
    setTimeout(() => {
      void chrome.action.setBadgeText({ text: '', tabId }).catch(() => undefined);
      if (title) void chrome.action.setTitle({ title: t('sw.actionTitle'), tabId }).catch(() => undefined);
    }, title ? 6000 : 2500);
  } catch {
    /* the tab may already be gone */
  }
}

// ---------------------------------------------------------------------------
// Offscreen document lifecycle
// ---------------------------------------------------------------------------

async function hasOffscreenDocument(): Promise<boolean> {
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT' as chrome.runtime.ContextType],
    });
    return contexts.length > 0;
  } catch {
    // Chromium builds without getContexts: fall back to the clients API.
    const scope = self as unknown as { clients: { matchAll(): Promise<Array<{ url: string }>> } };
    const matched = await scope.clients.matchAll();
    return matched.some((client: { url: string }) => client.url.includes(OFFSCREEN_PATH));
  }
}

async function ensureOffscreenDocument(): Promise<void> {
  if (await hasOffscreenDocument()) return;
  // Serialise creation so two rapid captures cannot race into two documents.
  if (!offscreenCreating) {
    offscreenCreating = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_PATH,
        reasons: ['WORKERS' as chrome.offscreen.Reason],
        justification:
          'Runs the bundled Tesseract WebAssembly engine locally to recognise text in the selected area. No data leaves the device.',
      })
      .catch((error) => {
        // A concurrent creation is a benign race, not a failure.
        if (!String((error as Error)?.message ?? error).includes('Only a single offscreen document')) {
          throw error;
        }
      })
      .finally(() => {
        offscreenCreating = null;
      });
  }
  await offscreenCreating;
}

let offscreenIdleTimer: ReturnType<typeof setTimeout> | null = null;
/** Recognitions and warm-ups in flight. The engine must not be released while > 0. */
let jobsInFlight = 0;

/**
 * Release the engine after a period of inactivity. Keeping a ~3 MB WASM heap
 * resident forever is wasteful, but tearing down too eagerly would make every
 * capture pay a multi-second cold start.
 */
function scheduleOffscreenTeardown(): void {
  cancelOffscreenTeardown();
  if (jobsInFlight > 0) return; // the last job to finish will schedule it
  offscreenIdleTimer = setTimeout(() => {
    offscreenIdleTimer = null;
    if (jobsInFlight > 0) return;
    void chrome.offscreen.closeDocument().catch(() => undefined);
  }, 60_000);
}

/** A new job must never find the document being closed underneath it. */
function cancelOffscreenTeardown(): void {
  if (offscreenIdleTimer) clearTimeout(offscreenIdleTimer);
  offscreenIdleTimer = null;
}

function beginJob(): void {
  jobsInFlight += 1;
  cancelOffscreenTeardown();
}

function endJob(): void {
  jobsInFlight = Math.max(0, jobsInFlight - 1);
  if (jobsInFlight === 0) scheduleOffscreenTeardown();
}

// ---------------------------------------------------------------------------
// Message routing
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message: RoutedMessage, sender, sendResponse) => {
  if (!message || message.target !== TARGET.serviceWorker) return undefined;

  switch (message.type) {
    case MSG.ocrProgressRelay: {
      // The offscreen document cannot message tabs itself; relay to the owner.
      if (typeof message.tabId === 'number') {
        void chrome.tabs
          .sendMessage(message.tabId, {
            type: MSG.ocrProgress,
            target: TARGET.content,
            requestId: message.requestId,
            progress: message.progress,
          })
          .catch(() => undefined);
      }
      return undefined;
    }

    case MSG.cancel: {
      cancelRecognition(message.requestId)
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }

    case MSG.captureTab: {
      captureVisibleTab(sender.tab)
        .then((dataUrl) => sendResponse({ ok: true, dataUrl }))
        .catch((error: unknown) =>
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : 'Capture failed',
          }),
        );
      return true;
    }

    case MSG.recognize: {
      recognize(message, sender)
        .then((result) => sendResponse({ ok: true, result }))
        .catch((error: unknown) =>
          sendResponse({ ok: false, error: describeError(error, 'Recognition failed') }),
        );
      return true;
    }

    case MSG.translate: {
      handleTranslate(message)
        .then((result) => sendResponse({ ok: true, result }))
        .catch((error: unknown) => {
          const code = error instanceof TranslateError ? error.code : undefined;
          sendResponse({
            ok: false,
            code,
            error: describeError(error, 'Translation failed'),
          });
        });
      return true;
    }

    case MSG.openSettings: {
      chrome.runtime.openOptionsPage().then(
        () => sendResponse({ ok: true }),
        () => sendResponse({ ok: false }),
      );
      return true;
    }

    case MSG.openSponsor: {
      chrome.tabs.create({ url: SPONSOR_URL }).then(
        () => sendResponse({ ok: true }),
        () => sendResponse({ ok: false }),
      );
      return true;
    }

    case MSG.warmup: {
      warmup(message.prefs)
        .then(() => sendResponse({ ok: true }))
        .catch((error: unknown) => sendResponse({ ok: false, error: describeError(error, 'Warmup failed') }));
      return true;
    }

    case MSG.getSettings: {
      getSettings().then((settings) => sendResponse({ ok: true, result: settings }));
      return true;
    }

    case MSG.updateSettings: {
      updateSettings((message.payload ?? {}) as Partial<RecognitionPrefs>).then((settings) =>
        sendResponse({ ok: true, result: settings }),
      );
      return true;
    }

    case MSG.languageStatus: {
      ensureOffscreenDocument()
        .then(() => chrome.runtime.sendMessage({ type: MSG.ocrStatus, target: TARGET.offscreen }))
        .then((response) => withStoredEngineMetrics(response as StatusResponse | undefined))
        .then((response) => sendResponse(response ?? { ok: false, error: 'No status' }))
        .catch((error: unknown) => sendResponse({ ok: false, error: describeError(error, 'Status failed') }));
      return true;
    }

    default:
      return undefined;
  }
});

async function captureVisibleTab(tab?: chrome.tabs.Tab): Promise<string> {
  // captureVisibleTab screenshots whichever tab is in front of the window. If
  // the user switched tabs mid-selection, a screenshot would show the wrong page.
  if (tab && tab.active === false) {
    throw new Error('This tab is no longer visible. Switch back to it and try again.');
  }
  const dataUrl = await chrome.tabs.captureVisibleTab(
    tab?.windowId ?? chrome.windows.WINDOW_ID_CURRENT,
    { format: 'png' },
  );
  if (!dataUrl) throw new Error('Capture returned an empty image');
  return dataUrl;
}

/** Stop the engine's current job (if any). The overlay has already moved on. */
async function cancelRecognition(requestId?: string): Promise<void> {
  if (!(await hasOffscreenDocument())) return;
  await chrome.runtime
    .sendMessage({ type: MSG.ocrCancel, target: TARGET.offscreen, requestId })
    .catch(() => undefined);
  scheduleOffscreenTeardown();
}

/** Turn runtime and browser failures into a sentence a user can act on. */
function describeError(error: unknown, fallback: string): string {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (!text) return fallback;
  if (/Receiving end does not exist|message port closed|Extension context invalidated/i.test(text)) {
    return 'The OCR engine stopped unexpectedly. Try again.';
  }
  return text;
}

async function recognize(
  message: RoutedMessage,
  sender: chrome.runtime.MessageSender,
): Promise<unknown> {
  if (!message.imageData) throw new Error('No image data supplied');

  const settings = await getSettings();
  const prefs = normalizePrefs({ ...settings, ...(message.prefs ?? {}) });

  beginJob();
  try {
    await ensureOffscreenDocument();

    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Recognition timed out')), OFFSCREEN_TIMEOUT_MS);
    });
    try {
      const response = (await Promise.race([
        chrome.runtime.sendMessage({
          type: MSG.ocrRecognize,
          target: TARGET.offscreen,
          requestId: message.requestId,
          // The engine reports progress back through us, to the tab that asked.
          tabId: sender.tab?.id,
          imageData: message.imageData,
          prefs,
        }),
        timeout,
      ])) as { ok?: boolean; result?: unknown; error?: string } | undefined;

      if (!response) throw new Error('The OCR engine did not respond');
      if (response.ok === false) throw new Error(response.error || 'Recognition failed');
      return response.result;
    } catch (error) {
      // On timeout the engine is still busy with the abandoned job. Stop it,
      // otherwise the next capture is refused with "another capture is running".
      if (error instanceof Error && error.message === 'Recognition timed out') {
        await cancelRecognition(message.requestId);
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  } finally {
    endJob();
  }
}

async function warmup(prefsOverride?: Partial<RecognitionPrefs>): Promise<void> {
  const settings = await getSettings();
  const prefs = normalizePrefs({ ...settings, ...(prefsOverride ?? {}) });
  beginJob();
  try {
    await ensureOffscreenDocument();
    const response = (await chrome.runtime.sendMessage({
      type: MSG.ocrWarmup,
      target: TARGET.offscreen,
      prefs,
    })) as { ok?: boolean; error?: string; result?: { engine?: Partial<EngineStatus> } } | undefined;
    if (response?.ok === false) throw new Error(response.error || 'Warmup failed');
    void persistEngineMetrics(response?.result?.engine);
  } finally {
    // Warm-up alone should not keep ~3 MB of engine resident indefinitely.
    endJob();
  }
}

// Warm the engine and refresh localised menus on browser start. A failure is
// harmless: the engine is created lazily again on the next capture.
chrome.runtime.onStartup.addListener(() => {
  void rebuildContextMenus();
  void warmup().catch(() => undefined);
});
