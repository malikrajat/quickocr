/**
 * Settings page logic.
 *
 * Reads and writes the single `ocrSettings` record consumed by the service
 * worker, plus the local language pack cache. Every control here maps to
 * behaviour that the recognition pipeline and overlay actually honour - there
 * are no decorative options.
 *
 * Changes save automatically: a control that changes is persisted straight
 * away, so there is no Save button to forget. The interface language applies
 * immediately, before the save finishes.
 */

import {
  DEFAULT_PREFS,
  normalizePrefs,
  type DocumentProfile,
  type LayoutPreset,
  type RecognitionPrefs,
  type SnapMode,
} from '../lib/types';
import { deleteCachedLanguage, downloadLanguage, listCachedLanguages } from '../lib/languageStore';
import { MSG, TARGET } from '../lib/protocol';
import {
  browserUiLanguage,
  createTranslator,
  isUiLanguagePref,
  UI_LANGUAGE_CHOICES,
  type MessageKey,
  type TranslateParams,
  type Translator,
  type UiLanguageCode,
  type UiLanguagePref,
} from '../lib/i18n';
import {
  OCR_LANGUAGES,
  isBundledLanguage,
  ocrLanguageName,
  ocrLanguageEntry,
} from '../lib/languages';
import { ACCENTS, accentLabelKey, accentOption, type CompactMode, type OverlayTheme } from '../lib/appearance';
import { normalizeHostname, normalizeSiteRules, type SiteRule, type SiteRuleMode } from '../lib/siteRules';

const STORAGE_KEY = 'ocrSettings';
const AUTOSAVE_DELAY_MS = 300;
const WALKTHROUGH_KEY = 'walkthroughSeen';
const KNOWN_SETTING_KEYS = [
  'language',
  'documentProfile',
  'layoutPreset',
  'confidenceThreshold',
  'preserveInterwordSpaces',
  'preprocess',
  'autoRead',
  'autoCopy',
  'uiLanguage',
  'snapMode',
  'rememberSelection',
  'showMagnifier',
  'translationOptIn',
  'overlayTheme',
  'accentColor',
  'compactCard',
  'historyEnabled',
  'siteRules',
];

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

const ui = {
  uiLanguage: el<HTMLSelectElement>('uiLanguage'),
  overlayTheme: el<HTMLSelectElement>('overlayTheme'),
  compactCard: el<HTMLSelectElement>('compactCard'),
  accentSwatches: el<HTMLDivElement>('accentSwatches'),
  siteRulesList: el<HTMLUListElement>('siteRulesList'),
  siteRulesEmpty: el<HTMLParagraphElement>('siteRulesEmpty'),
  siteRuleHost: el<HTMLInputElement>('siteRuleHost'),
  siteRuleAction: el<HTMLSelectElement>('siteRuleAction'),
  addSiteRuleBtn: el<HTMLButtonElement>('addSiteRuleBtn'),
  siteRuleError: el<HTMLParagraphElement>('siteRuleError'),
  engineWarmup: el<HTMLDivElement>('engineWarmup'),
  engineWarmupText: el<HTMLSpanElement>('engineWarmupText'),
  engineLoadText: el<HTMLParagraphElement>('engineLoadText'),
  refreshEngineBtn: el<HTMLButtonElement>('refreshEngineBtn'),
  historyEnabled: el<HTMLInputElement>('historyEnabled'),
  clearHistoryBtn: el<HTMLButtonElement>('clearHistoryBtn'),
  exportSettingsBtn: el<HTMLButtonElement>('exportSettingsBtn'),
  importSettingsBtn: el<HTMLButtonElement>('importSettingsBtn'),
  importSettingsFile: el<HTMLInputElement>('importSettingsFile'),
  replayWalkthroughBtn: el<HTMLButtonElement>('replayWalkthroughBtn'),
  snapMode: el<HTMLSelectElement>('snapMode'),
  documentProfile: el<HTMLSelectElement>('documentProfile'),
  layoutPreset: el<HTMLSelectElement>('layoutPreset'),
  language: el<HTMLSelectElement>('language'),
  confidenceThreshold: el<HTMLInputElement>('confidenceThreshold'),
  thresholdError: el<HTMLParagraphElement>('thresholdError'),
  autoRead: el<HTMLInputElement>('autoRead'),
  autoCopy: el<HTMLInputElement>('autoCopy'),
  rememberSelection: el<HTMLInputElement>('rememberSelection'),
  showMagnifier: el<HTMLInputElement>('showMagnifier'),
  translationOptIn: el<HTMLInputElement>('translationOptIn'),
  clearCorrectionsBtn: el<HTMLButtonElement>('clearCorrectionsBtn'),
  autoEnhance: el<HTMLInputElement>('autoEnhance'),
  sharpen: el<HTMLInputElement>('sharpen'),
  binarize: el<HTMLInputElement>('binarize'),
  grayscale: el<HTMLInputElement>('grayscale'),
  contrastStretch: el<HTMLInputElement>('contrastStretch'),
  preserveInterwordSpaces: el<HTMLInputElement>('preserveInterwordSpaces'),
  downloadLanguageBtn: el<HTMLButtonElement>('downloadLanguageBtn'),
  languageStatus: el<HTMLDivElement>('languageStatus'),
  languageStatusText: el<HTMLSpanElement>('languageStatusText'),
  storageStatus: el<HTMLDivElement>('storageStatus'),
  storageStatusText: el<HTMLSpanElement>('storageStatusText'),
  resetBtn: el<HTMLButtonElement>('resetBtn'),
  clearDataBtn: el<HTMLButtonElement>('clearDataBtn'),
  toast: el<HTMLDivElement>('toast'),
};

let cachedLanguages: string[] = [];
let saveTimer: ReturnType<typeof setTimeout> | null = null;
/** Incremented per save so an older, slower write can never overwrite the newest status. */
let saveSeq = 0;
/** Rules edited in the per-site rules card (persisted with the other settings). */
let siteRules: SiteRule[] = [];
/** Accent chosen in the swatch row (persisted as `accentColor`). */
let currentAccent = 'indigo';
/** Guards overlapping engine status refreshes. */
let engineSeq = 0;

// --- interface language -----------------------------------------------------

const initial = createTranslator('auto', browserUiLanguage());
let uiLang: UiLanguageCode = initial.lang;
let t: Translator = initial.t;

function applyI18n(): void {
  document.documentElement.lang = uiLang;
  document.title = t('settings.docTitle');
  document.querySelectorAll<HTMLElement>('[data-i18n]').forEach((node) => {
    const key = node.dataset.i18n as MessageKey | undefined;
    if (key) node.textContent = t(key);
  });
  document.querySelectorAll<HTMLElement>('[data-i18n-aria-label]').forEach((node) => {
    const key = node.dataset.i18nAriaLabel as MessageKey | undefined;
    if (key) node.setAttribute('aria-label', t(key));
  });
  document.querySelectorAll<HTMLElement>('[data-i18n-placeholder]').forEach((node) => {
    const key = node.dataset.i18nPlaceholder as MessageKey | undefined;
    if (key) node.setAttribute('placeholder', t(key));
  });
  populateUiLanguageOptions();
  populateOcrLanguageOptions();
  renderAccentSwatches();
  renderSiteRules();
  applySettingsAccent(currentAccent);
}

// --- accent colour ----------------------------------------------------------

function applySettingsAccent(id: string): void {
  const accent = accentOption(id);
  const style = document.documentElement.style;
  style.setProperty('--accent', accent.color);
  style.setProperty('--accent-strong', accent.strong);
  style.setProperty('--accent-soft', `color-mix(in srgb, ${accent.color} 14%, transparent)`);
}

function updateAccentButtons(): void {
  ui.accentSwatches.querySelectorAll<HTMLButtonElement>('[data-accent]').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.accent === currentAccent));
  });
}

function renderAccentSwatches(): void {
  ui.accentSwatches.textContent = '';
  for (const accent of ACCENTS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'accent-swatch';
    button.dataset.accent = accent.id;
    const label = t(accentLabelKey(accent.id) as MessageKey);
    button.setAttribute('aria-pressed', String(accent.id === currentAccent));
    button.title = label;
    const dot = document.createElement('span');
    dot.className = 'accent-dot';
    dot.style.background = accent.color;
    button.appendChild(dot);
    button.appendChild(document.createTextNode(label));
    button.addEventListener('click', () => {
      currentAccent = accent.id;
      applySettingsAccent(currentAccent);
      updateAccentButtons();
      void saveNow();
    });
    ui.accentSwatches.appendChild(button);
  }
}

// --- per-site rules -----------------------------------------------------------

const RULE_MODE_KEYS: Record<SiteRuleMode, MessageKey> = {
  autoCopy: 'settings.rules.mode.autoCopy',
  noAutoCopy: 'settings.rules.mode.noAutoCopy',
  disabled: 'settings.rules.mode.disabled',
};

function renderSiteRules(): void {
  ui.siteRulesList.textContent = '';
  ui.siteRulesEmpty.hidden = siteRules.length > 0;
  for (const rule of siteRules) {
    const item = document.createElement('li');
    item.className = 'rule-item';
    item.dataset.host = rule.host;
    const host = document.createElement('span');
    host.className = 'rule-host';
    host.textContent = rule.host;
    const mode = document.createElement('span');
    mode.className = 'rule-mode';
    mode.textContent = t(RULE_MODE_KEYS[rule.mode]);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'rule-remove';
    remove.dataset.removeHost = rule.host;
    remove.textContent = '✕';
    const title = t('settings.rules.removeTitle', { host: rule.host });
    remove.title = title;
    remove.setAttribute('aria-label', title);
    item.appendChild(host);
    item.appendChild(mode);
    item.appendChild(remove);
    ui.siteRulesList.appendChild(item);
  }
}

/** Switch the interface language and re-render every static label. */
function setUiLanguage(pref: UiLanguagePref): void {
  const bundle = createTranslator(pref, browserUiLanguage());
  uiLang = bundle.lang;
  t = bundle.t;
  applyI18n();
}

function populateUiLanguageOptions(): void {
  const current = isUiLanguagePref(ui.uiLanguage.value) ? ui.uiLanguage.value : 'auto';
  ui.uiLanguage.textContent = '';
  const auto = document.createElement('option');
  auto.value = 'auto';
  auto.textContent = t('settings.interface.auto');
  ui.uiLanguage.appendChild(auto);
  for (const choice of UI_LANGUAGE_CHOICES) {
    const option = document.createElement('option');
    option.value = choice.code;
    option.textContent = choice.nativeName;
    option.lang = choice.code;
    ui.uiLanguage.appendChild(option);
  }
  ui.uiLanguage.value = current;
}

function ensureOcrOption(code: string): void {
  if (!code) return;
  const exists = Array.from(ui.language.options).some((option) => option.value === code);
  if (exists) return;
  const entry = ocrLanguageEntry(code);
  const option = document.createElement('option');
  option.value = code;
  option.textContent = entry ? ocrLanguageName(code, uiLang) : code;
  option.lang = uiLang;
  ui.language.appendChild(option);
}

function populateOcrLanguageOptions(): void {
  const current = ui.language.value || 'eng';
  ui.language.textContent = '';
  for (const entry of OCR_LANGUAGES) {
    const option = document.createElement('option');
    option.value = entry.code;
    option.textContent = ocrLanguageName(entry.code, uiLang);
    option.lang = uiLang;
    ui.language.appendChild(option);
  }
  ensureOcrOption(current);
  ui.language.value = current;
}

// --- toast / status ---------------------------------------------------------

let toastTimer: ReturnType<typeof setTimeout> | null = null;
function showToast(message: string): void {
  ui.toast.textContent = message;
  ui.toast.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ui.toast.classList.remove('show'), 2600);
}

type Tone = 'ok' | 'warn' | 'idle';

function setStatus(node: HTMLDivElement, text: HTMLSpanElement, message: string, tone: Tone = 'idle'): void {
  node.className = `status${tone === 'idle' ? '' : ` ${tone}`}`;
  text.textContent = message;
}

interface StatusState {
  key: MessageKey;
  params?: TranslateParams;
  tone: Tone;
}

let storageStatusState: StatusState = { key: 'settings.data.ready', tone: 'idle' };

function showStorageStatus(key: MessageKey, tone: Tone = 'idle', params?: TranslateParams): void {
  storageStatusState = { key, params, tone };
  setStatus(ui.storageStatus, ui.storageStatusText, t(key, params), tone);
}

// --- validation ---------------------------------------------------------------

/** Parse the review threshold. Returns null (and explains why) when it is not a whole number 0-100. */
function readThreshold(): number | null {
  const raw = ui.confidenceThreshold.value.trim();
  const value = Number(raw);
  if (raw === '' || !Number.isFinite(value) || !Number.isInteger(value)) {
    return null;
  }
  if (value < 0 || value > 100) return null;
  return value;
}

function validateThreshold(): boolean {
  const ok = readThreshold() !== null;
  ui.thresholdError.textContent = ok ? '' : t('settings.confidence.error');
  ui.confidenceThreshold.setAttribute('aria-invalid', String(!ok));
  return ok;
}

// --- read / write -----------------------------------------------------------

/** The form as preferences, or null while the threshold is being typed and is invalid. */
function readForm(): RecognitionPrefs | null {
  const threshold = readThreshold();
  if (threshold === null) return null;
  return normalizePrefs({
    language: ui.language.value || 'eng',
    documentProfile: ui.documentProfile.value as DocumentProfile,
    layoutPreset: ui.layoutPreset.value as LayoutPreset,
    confidenceThreshold: threshold,
    preserveInterwordSpaces: ui.preserveInterwordSpaces.checked,
    autoRead: ui.autoRead.checked,
    autoCopy: ui.autoCopy.checked,
    uiLanguage: isUiLanguagePref(ui.uiLanguage.value) ? ui.uiLanguage.value : 'auto',
    snapMode: (ui.snapMode.value as SnapMode) || 'lines',
    rememberSelection: ui.rememberSelection.checked,
    showMagnifier: ui.showMagnifier.checked,
    translationOptIn: ui.translationOptIn.checked,
    overlayTheme: (ui.overlayTheme.value as OverlayTheme) || 'page',
    accentColor: currentAccent,
    compactCard: (ui.compactCard.value as CompactMode) || 'auto',
    historyEnabled: ui.historyEnabled.checked,
    siteRules: siteRules.map((rule) => ({ ...rule })),
    preprocess: {
      auto: ui.autoEnhance.checked,
      upscale: 1,
      grayscale: ui.grayscale.checked,
      contrastStretch: ui.contrastStretch.checked,
      sharpen: ui.sharpen.checked,
      binarize: ui.binarize.checked,
      invertIfNeeded: ui.autoEnhance.checked,
    },
  });
}

function writeForm(prefs: RecognitionPrefs): void {
  ensureOcrOption(prefs.language);
  ui.language.value = prefs.language;
  ui.uiLanguage.value = prefs.uiLanguage;
  ui.snapMode.value = prefs.snapMode;
  ui.documentProfile.value = prefs.documentProfile;
  ui.layoutPreset.value = prefs.layoutPreset;
  ui.confidenceThreshold.value = String(prefs.confidenceThreshold);
  ui.preserveInterwordSpaces.checked = prefs.preserveInterwordSpaces;
  ui.autoRead.checked = prefs.autoRead;
  ui.autoCopy.checked = prefs.autoCopy;
  ui.rememberSelection.checked = prefs.rememberSelection;
  ui.showMagnifier.checked = prefs.showMagnifier;
  ui.translationOptIn.checked = prefs.translationOptIn;
  ui.overlayTheme.value = prefs.overlayTheme;
  ui.compactCard.value = prefs.compactCard;
  currentAccent = prefs.accentColor;
  applySettingsAccent(currentAccent);
  updateAccentButtons();
  ui.historyEnabled.checked = prefs.historyEnabled;
  siteRules = prefs.siteRules.map((rule) => ({ ...rule }));
  ui.siteRuleError.textContent = '';
  ui.siteRuleHost.removeAttribute('aria-invalid');
  renderSiteRules();
  ui.autoEnhance.checked = prefs.preprocess.auto;
  ui.sharpen.checked = prefs.preprocess.sharpen;
  ui.binarize.checked = prefs.preprocess.binarize;
  ui.grayscale.checked = prefs.preprocess.grayscale;
  ui.contrastStretch.checked = prefs.preprocess.contrastStretch;
  validateThreshold();
}

async function loadPrefs(): Promise<RecognitionPrefs> {
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    return normalizePrefs(stored?.[STORAGE_KEY] as Partial<RecognitionPrefs> | undefined);
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

async function loadLanguageState(): Promise<void> {
  try {
    cachedLanguages = await listCachedLanguages();
  } catch {
    cachedLanguages = [];
  }
  updateLanguageStatus();
}

function updateLanguageStatus(): void {
  const selected = ui.language.value;
  const name = ocrLanguageName(selected, uiLang);
  if (isBundledLanguage(selected)) {
    setStatus(ui.languageStatus, ui.languageStatusText, t('settings.language.builtInStatus', { name }), 'ok');
    ui.downloadLanguageBtn.disabled = true;
    ui.downloadLanguageBtn.textContent = t('settings.language.builtIn');
    return;
  }
  ui.downloadLanguageBtn.disabled = false;
  if (cachedLanguages.includes(selected)) {
    ui.downloadLanguageBtn.textContent = t('settings.language.redownload');
    setStatus(ui.languageStatus, ui.languageStatusText, t('settings.language.installedStatus', { name }), 'ok');
  } else {
    ui.downloadLanguageBtn.textContent = t('settings.language.download');
    setStatus(
      ui.languageStatus,
      ui.languageStatusText,
      t('settings.language.missingStatus', { name }),
      'warn',
    );
  }
}

// --- engine status ---------------------------------------------------------------

interface EngineStatusPayload {
  engine?: {
    ready?: boolean;
    language?: string;
    firstLoadMs?: number | null;
    lastLoadMs?: number | null;
    loadedAt?: number | null;
    loads?: number;
  };
  warmup?: { status?: string; language?: string; durationMs?: number; error?: string };
}

function renderEngineStatus(result: EngineStatusPayload | undefined): void {
  const engine = result?.engine ?? {};
  const warmup = result?.warmup ?? { status: 'idle' };
  const languageCode = warmup.language || engine.language || ui.language.value;
  const languageName = ocrLanguageName(languageCode, uiLang);
  const ready = Boolean(engine.ready);
  if (ready) {
    setStatus(ui.engineWarmup, ui.engineWarmupText, t('settings.engine.warmupReady', { language: languageName }), 'ok');
  } else if (warmup.status === 'running') {
    setStatus(ui.engineWarmup, ui.engineWarmupText, t('settings.engine.warmupRunning'), 'idle');
  } else if (warmup.status === 'failed') {
    const rawError = warmup.error || 'unknown error';
    const error = /not installed/i.test(rawError) ? t('settings.engine.packMissing') : rawError;
    setStatus(ui.engineWarmup, ui.engineWarmupText, t('settings.engine.warmupFailed', { error }), 'warn');
  } else {
    setStatus(ui.engineWarmup, ui.engineWarmupText, t('settings.engine.warmupIdle'), 'warn');
  }
  const firstMs = typeof engine.firstLoadMs === 'number' ? engine.firstLoadMs : null;
  ui.engineLoadText.textContent =
    firstMs !== null
      ? t('settings.engine.firstLoad', { seconds: (firstMs / 1000).toFixed(1) })
      : t('settings.engine.firstLoadUnknown');
}

async function refreshEngineStatus(warmUp = false): Promise<void> {
  const seq = (engineSeq += 1);
  if (warmUp) {
    setStatus(ui.engineWarmup, ui.engineWarmupText, t('settings.engine.warmupRunning'), 'idle');
    try {
      const prefs = readForm() ?? (await loadPrefs());
      await chrome.runtime.sendMessage({ type: MSG.warmup, target: TARGET.serviceWorker, prefs });
    } catch {
      /* the status query below reports the failure */
    }
  }
  if (seq !== engineSeq) return;
  try {
    const response = (await chrome.runtime.sendMessage({
      type: MSG.languageStatus,
      target: TARGET.serviceWorker,
    })) as { ok?: boolean; result?: EngineStatusPayload; error?: string } | undefined;
    if (seq !== engineSeq) return;
    if (!response?.ok || !response.result) throw new Error(response?.error || 'No status');
    renderEngineStatus(response.result);
  } catch (error) {
    if (seq !== engineSeq) return;
    setStatus(
      ui.engineWarmup,
      ui.engineWarmupText,
      t('settings.engine.warmupFailed', { error: error instanceof Error ? error.message : 'unknown error' }),
      'warn',
    );
    ui.engineLoadText.textContent = t('settings.engine.firstLoadUnknown');
  }
}

// --- saving ---------------------------------------------------------------------

/** Write settings and let the service worker warm the engine for them. */
async function persist(prefs: RecognitionPrefs): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEY]: prefs });
  // Warm-up is an optimisation: if it fails the engine loads on the next capture.
  try {
    await chrome.runtime.sendMessage({ type: MSG.warmup, target: TARGET.serviceWorker, prefs });
  } catch {
    /* ignored on purpose */
  }
}

/** Save what is on the form now. Invalid input is reported, not saved. */
async function saveNow(): Promise<void> {
  const seq = (saveSeq += 1);
  const prefs = readForm();
  if (!prefs) {
    validateThreshold();
    showStorageStatus('settings.data.notSaved', 'warn');
    return;
  }
  showStorageStatus('settings.data.saving', 'idle');
  try {
    await persist(prefs);
    if (seq !== saveSeq) return; // a newer change has already taken over the status line
    showStorageStatus('settings.data.saved', 'ok');
    void refreshEngineStatus(false);
  } catch (error) {
    if (seq !== saveSeq) return;
    showStorageStatus('settings.data.saveFailed', 'warn', {
      error: error instanceof Error ? error.message : 'unknown error',
    });
  }
}

/** Debounce bursts of typing so the form is written once it settles. */
function scheduleSave(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void saveNow();
  }, AUTOSAVE_DELAY_MS);
}

// --- controls -------------------------------------------------------------------

// Every control saves itself. Text entry is debounced; choices save at once.
const instantControls: HTMLElement[] = [
  ui.overlayTheme,
  ui.compactCard,
  ui.historyEnabled,
  ui.snapMode,
  ui.documentProfile,
  ui.layoutPreset,
  ui.autoRead,
  ui.autoCopy,
  ui.rememberSelection,
  ui.showMagnifier,
  ui.translationOptIn,
  ui.autoEnhance,
  ui.sharpen,
  ui.binarize,
  ui.grayscale,
  ui.contrastStretch,
  ui.preserveInterwordSpaces,
];
for (const control of instantControls) {
  control.addEventListener('change', () => {
    void saveNow();
  });
}

// Turning local history off also deletes anything already stored.
ui.historyEnabled.addEventListener('change', () => {
  if (!ui.historyEnabled.checked) void chrome.storage.local.remove('readHistory').catch(() => undefined);
});

// --- per-site rules controls -------------------------------------------------------

ui.addSiteRuleBtn.addEventListener('click', () => {
  const host = normalizeHostname(ui.siteRuleHost.value);
  if (!host) {
    ui.siteRuleError.textContent = t('settings.rules.invalidHost');
    ui.siteRuleHost.setAttribute('aria-invalid', 'true');
    ui.siteRuleHost.focus();
    return;
  }
  ui.siteRuleError.textContent = '';
  ui.siteRuleHost.removeAttribute('aria-invalid');
  const requested = ui.siteRuleAction.value;
  const mode: SiteRuleMode = (['autoCopy', 'noAutoCopy', 'disabled'] as SiteRuleMode[]).includes(requested as SiteRuleMode)
    ? (requested as SiteRuleMode)
    : 'autoCopy';
  siteRules = normalizeSiteRules([...siteRules.filter((rule) => rule.host !== host), { host, mode }]);
  ui.siteRuleHost.value = '';
  renderSiteRules();
  void saveNow();
});

ui.siteRuleHost.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    ui.addSiteRuleBtn.click();
  }
});

ui.siteRulesList.addEventListener('click', (event) => {
  const target = event.target as HTMLElement | null;
  const remove = target?.closest?.('[data-remove-host]') as HTMLElement | null;
  if (!remove) return;
  const host = remove.dataset.removeHost;
  siteRules = siteRules.filter((rule) => rule.host !== host);
  renderSiteRules();
  void saveNow();
});

// --- engine status / history / backup / onboarding controls --------------------------

ui.refreshEngineBtn.addEventListener('click', () => {
  void refreshEngineStatus(true);
});

ui.clearHistoryBtn.addEventListener('click', async () => {
  if (!confirm(t('settings.data.confirmClearHistory'))) return;
  try {
    await chrome.storage.local.remove('readHistory');
    showToast(t('settings.data.historyCleared'));
  } catch {
    showToast(t('settings.data.clearFailed'));
  }
});

ui.replayWalkthroughBtn.addEventListener('click', async () => {
  try {
    await chrome.storage.local.remove(WALKTHROUGH_KEY);
    showToast(t('settings.data.walkthroughReset'));
  } catch {
    showToast(t('settings.data.clearFailed'));
  }
});

function fileStamp(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
}

function downloadJsonFile(filename: string, data: unknown): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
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

ui.exportSettingsBtn.addEventListener('click', () => {
  const prefs = readForm();
  if (!prefs) {
    validateThreshold();
    showStorageStatus('settings.data.notSaved', 'warn');
    return;
  }
  try {
    downloadJsonFile(`quickocr-settings-${fileStamp()}.json`, {
      app: 'quickocr',
      schema: 1,
      exportedAt: new Date().toISOString(),
      settings: prefs,
    });
    showToast(t('settings.backup.exported'));
  } catch (error) {
    showStorageStatus('settings.backup.importFailed', 'warn', {
      error: error instanceof Error ? error.message : 'download failed',
    });
  }
});

ui.importSettingsBtn.addEventListener('click', () => ui.importSettingsFile.click());

ui.importSettingsFile.addEventListener('change', async () => {
  const file = ui.importSettingsFile.files?.[0];
  ui.importSettingsFile.value = '';
  if (!file) return;
  let imported: RecognitionPrefs;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(t('settings.backup.invalid'));
    }
    const container = parsed as Record<string, unknown>;
    const raw =
      container.settings && typeof container.settings === 'object' && !Array.isArray(container.settings)
        ? (container.settings as Record<string, unknown>)
        : container;
    if (!KNOWN_SETTING_KEYS.some((key) => key in raw)) {
      throw new Error(t('settings.backup.invalid'));
    }
    imported = normalizePrefs(raw as Partial<RecognitionPrefs>);
  } catch (error) {
    const message =
      error instanceof SyntaxError
        ? t('settings.backup.invalid')
        : error instanceof Error
          ? error.message
          : t('settings.backup.invalid');
    const text = t('settings.backup.importFailed', { error: message });
    setStatus(ui.storageStatus, ui.storageStatusText, text, 'warn');
    showToast(text);
    return;
  }

  writeForm(imported);
  setUiLanguage(imported.uiLanguage);
  updateLanguageStatus();
  validateThreshold();
  showStorageStatus('settings.data.saving', 'idle');
  try {
    await persist(imported);
    showStorageStatus('settings.data.saved', 'ok');
    showToast(t('settings.backup.imported'));
    void refreshEngineStatus(false);
  } catch (error) {
    showStorageStatus('settings.data.saveFailed', 'warn', {
      error: error instanceof Error ? error.message : 'unknown error',
    });
  }
});

ui.uiLanguage.addEventListener('change', () => {
  const pref: UiLanguagePref = isUiLanguagePref(ui.uiLanguage.value) ? ui.uiLanguage.value : 'auto';
  setUiLanguage(pref);
  // Re-render everything that was written in the previous language.
  updateLanguageStatus();
  validateThreshold();
  showStorageStatus(storageStatusState.key, storageStatusState.tone, storageStatusState.params);
  void saveNow();
  void refreshEngineStatus(false);
});

ui.confidenceThreshold.addEventListener('input', () => {
  validateThreshold();
  scheduleSave();
});
ui.confidenceThreshold.addEventListener('blur', () => {
  if (validateThreshold()) void saveNow();
});

ui.language.addEventListener('change', () => {
  updateLanguageStatus();
  void saveNow();
});

// Warn about the combination that most often hurts accuracy.
ui.binarize.addEventListener('change', () => {
  if (ui.binarize.checked && ui.documentProfile.value === 'screenshot') {
    showToast(t('settings.warn.binarizeScreenshot'));
  }
});

ui.resetBtn.addEventListener('click', async () => {
  if (!confirm(t('settings.data.confirmReset'))) return;
  writeForm({ ...DEFAULT_PREFS, preprocess: { ...DEFAULT_PREFS.preprocess } });
  setUiLanguage(DEFAULT_PREFS.uiLanguage);
  updateLanguageStatus();
  validateThreshold();
  await saveNow();
  showToast(t('settings.data.restored'));
  void refreshEngineStatus(false);
});

ui.clearDataBtn.addEventListener('click', async () => {
  if (!confirm(t('settings.data.confirmClear'))) return;
  try {
    const installed = await listCachedLanguages();
    for (const code of installed) {
      if (!isBundledLanguage(code)) await deleteCachedLanguage(code);
    }
    await chrome.storage.local.remove([
      STORAGE_KEY,
      'lastSelections',
      'readHistory',
      'wordCorrections',
      'translationTarget',
      WALKTHROUGH_KEY,
      'engineMetrics',
    ]);
    writeForm({ ...DEFAULT_PREFS, preprocess: { ...DEFAULT_PREFS.preprocess } });
    setUiLanguage(DEFAULT_PREFS.uiLanguage);
    await loadLanguageState();
    validateThreshold();
    showToast(t('settings.data.cleared'));
    showStorageStatus('settings.data.clearedStatus', 'ok');
    void refreshEngineStatus(false);
  } catch (error) {
    setStatus(
      ui.storageStatus,
      ui.storageStatusText,
      `${t('settings.data.clearFailed')}: ${error instanceof Error ? error.message : 'unknown error'}`,
      'warn',
    );
  }
});

ui.clearCorrectionsBtn.addEventListener('click', async () => {
  if (!confirm(t('settings.data.confirmClearCorrections'))) return;
  try {
    await chrome.storage.local.remove('wordCorrections');
    showToast(t('settings.data.correctionsCleared'));
  } catch {
    showToast(t('settings.data.clearFailed'));
  }
});

ui.downloadLanguageBtn.addEventListener('click', async () => {
  const code = ui.language.value;
  const name = ocrLanguageName(code, uiLang);
  ui.downloadLanguageBtn.disabled = true;
  setStatus(ui.languageStatus, ui.languageStatusText, t('settings.language.downloading', { name }), 'idle');
  let failed = false;

  try {
    await downloadLanguage(code, (received, total) => {
      const size = `${(received / 1_048_576).toFixed(1)} MB`;
      const percent = total ? t('settings.language.percent', { percent: Math.round((received / total) * 100) }) : '';
      setStatus(
        ui.languageStatus,
        ui.languageStatusText,
        t('settings.language.downloadingProgress', { name, size, percent }),
        'idle',
      );
    });
    // Save only the language. Writing the whole form here would also commit
    // any half-finished edits elsewhere on the page.
    const stored = await loadPrefs();
    await persist({ ...stored, language: code });
    cachedLanguages = await listCachedLanguages();
    updateLanguageStatus();
    showToast(t('settings.language.readyToast', { name }));
    void refreshEngineStatus(false);
  } catch (error) {
    failed = true;
    setStatus(
      ui.languageStatus,
      ui.languageStatusText,
      t('settings.language.downloadFailed', {
        error: error instanceof Error ? error.message : 'unknown error',
      }),
      'warn',
    );
  } finally {
    if (failed) {
      // Keep the error message visible; only re-enable the button.
      ui.downloadLanguageBtn.disabled = false;
      ui.downloadLanguageBtn.textContent = cachedLanguages.includes(code)
        ? t('settings.language.redownload')
        : t('settings.language.download');
    } else {
      updateLanguageStatus();
    }
  }
});

// --- boot -------------------------------------------------------------------

async function boot(): Promise<void> {
  const prefs = await loadPrefs();
  setUiLanguage(prefs.uiLanguage);
  writeForm(prefs);
  await loadLanguageState();
  showStorageStatus('settings.data.autoSave', 'idle');
  void refreshEngineStatus(true);
}

void boot();
