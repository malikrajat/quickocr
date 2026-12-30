/**
 * E2E checks for the result card, output/sharing and accuracy features:
 *   - live word/character/line counts, undo/redo, low-confidence highlights
 *   - side-by-side image, pin, history of recent reads
 *   - copy as (plain / Markdown / one line), send to, export (.md/.csv/.docx)
 *   - format detection (table, code with language fence, plain text)
 *   - opt-in translation (opt-in gate, mocked endpoint, use/copy translation)
 *   - per-selection language override, learned word corrections, enhancement hint
 *   - batch re-read with another content type
 *   - settings: translation opt-in + clear learned corrections
 *
 *   pnpm build && node tests/e2e/result-features-e2e.cjs
 * QUICKOCR_ONLY=counts,formats,... runs a subset; QUICKOCR_PLAYWRIGHT sets Playwright.
 */

const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');

const root = path.join(__dirname, '..', '..');
const dist = path.join(root, 'dist');
const PORT = 5066;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const { prepareTestDist } = require('./prepare-dist.cjs');

function loadPlaywright() {
  const candidates = [
    process.env.QUICKOCR_PLAYWRIGHT,
    path.join(root, '..', 'quickocr', 'node_modules', 'playwright'),
    path.join(root, 'node_modules', 'playwright'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {
      /* try next */
    }
  }
  throw new Error('Playwright not found. Set QUICKOCR_PLAYWRIGHT to its module path.');
}
const { chromium } = loadPlaywright();

const ONLY = process.env.QUICKOCR_ONLY ? new Set(process.env.QUICKOCR_ONLY.split(',')) : null;
const want = (name) => !ONLY || ONLY.has(name);

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

const page = (body) =>
  `<!doctype html><meta charset="utf-8"><title>QuickOCR result fixture</title><body style="margin:0;width:1280px;height:900px;position:relative;background:#fff;overflow:hidden">${body}</body>`;

const fixtures = {
  '/plain': page(`
    <p id="txt" style="position:absolute;left:200px;top:200px;margin:0;font:700 28px Arial,sans-serif;color:#111;white-space:nowrap">Plain fixture text</p>
    <button id="page-btn" style="position:absolute;left:80px;top:420px;width:170px;height:46px;font:600 18px Arial,sans-serif;cursor:pointer">Click me</button>
    <span id="click-count" style="position:absolute;left:270px;top:432px;font:600 18px Arial,sans-serif">0</span>
    <input id="page-input" style="position:absolute;left:80px;top:500px;width:240px;height:36px;font:16px Arial,sans-serif" />
    <script>
      let clicks = 0;
      document.getElementById('page-btn').addEventListener('click', () => {
        clicks += 1;
        document.getElementById('click-count').textContent = String(clicks);
      });
    </script>
  `),
  '/german': page(`
    <p style="position:absolute;left:120px;top:160px;margin:0;font:700 32px Arial,sans-serif;color:#111;white-space:nowrap">Guten Morgen Berlin</p>
    <p style="position:absolute;left:120px;top:220px;margin:0;font:700 32px Arial,sans-serif;color:#111;white-space:nowrap">Die Bestellung ist unterwegs</p>
  `),
  '/fixure': page(`
    <p style="position:absolute;left:200px;top:205px;margin:0;font:700 28px Arial,sans-serif;color:#111;white-space:nowrap">Plain fixure text</p>
  `),
  '/enhance': page(`
    <p style="position:absolute;left:200px;top:205px;margin:0;font:600 22px Arial,sans-serif;color:#111;white-space:nowrap">Enhancement preview text</p>
  `),
  '/uniform': page(`
    <p style="position:absolute;left:200px;top:320px;margin:0;font:700 28px Arial,sans-serif;color:#111;white-space:nowrap">Synthetic card tests</p>
  `),
};

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const BASE_PREFS = {
  language: 'eng',
  documentProfile: 'auto',
  layoutPreset: 'balanced',
  confidenceThreshold: 60,
  preserveInterwordSpaces: true,
  preprocess: {
    auto: true,
    upscale: 1,
    grayscale: true,
    contrastStretch: true,
    sharpen: false,
    binarize: false,
    invertIfNeeded: true,
  },
  autoRead: false,
  autoCopy: false,
  uiLanguage: 'en',
  snapMode: 'off',
  rememberSelection: false,
  showMagnifier: false,
  translationOptIn: false,
  historyEnabled: true,
};

const report = [];
function check(name, pass, detail = '') {
  report.push({ name, pass, detail });
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

async function setPrefs(sw, overrides = {}) {
  const prefs = { ...BASE_PREFS, ...overrides };
  await sw.evaluate(async (p) => {
    await chrome.storage.local.set({ ocrSettings: p });
  }, prefs);
  return prefs;
}

async function getStorage(sw, key) {
  return sw.evaluate(async (k) => (await chrome.storage.local.get(k))[k], key);
}

async function go(page, route) {
  await page.goto(`${ORIGIN}${route}`);
  await page.bringToFront();
  await page.waitForTimeout(80);
}

async function armOverlay(sw) {
  await sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const id = tab.id;
    const [loaded] = await chrome.scripting.executeScript({
      target: { tabId: id },
      func: () => Boolean(window.__QUICKOCR_LOADED__),
    });
    if (loaded?.result) await chrome.tabs.sendMessage(id, { type: 'OCR_ARM', target: 'content' }).catch(() => null);
    else await chrome.scripting.executeScript({ target: { tabId: id }, files: ['content-selection.js'] });
  });
}

async function waitHost(page, timeout = 10000) {
  await page.waitForSelector('#quickocr-host', { state: 'attached', timeout });
}

async function waitPrefetch(page) {
  await page.waitForFunction(
    () => {
      const host = document.getElementById('quickocr-host');
      return Boolean(host && host.style.opacity !== '0');
    },
    undefined,
    { timeout: 10000 },
  );
}

async function closeOverlay(page) {
  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.press('Escape').catch(() => null);
    await page.waitForTimeout(70);
  }
}

async function drag(page, x1, y1, x2, y2) {
  await page.mouse.move(x1, y1);
  await page.mouse.down();
  await page.mouse.move(x2, y2, { steps: 8 });
  await page.mouse.up();
}

async function dragAround(page, box, pad = 10) {
  await drag(page, box.x - pad, box.y - pad, box.x + box.width + pad, box.y + box.height + pad);
}

async function waitForResult(page, timeout = 150000) {
  await page.waitForSelector('[data-quickocr="result"]', { timeout });
  return (await page.locator('[data-quickocr="result"] .text').innerText()).trim();
}

function makeResult(text, opts = {}) {
  return {
    text,
    confidence: opts.confidence ?? 88,
    wordConfidences: opts.wordConfidences,
    previewDataUrl: opts.previewDataUrl,
    areaCount: opts.areaCount,
    quality: {
      width: 320,
      height: 90,
      sharpnessScore: 120,
      estimatedTextHeight: 22,
      contrastRange: 200,
      inkRatio: 0.1,
      inverted: false,
      captureQuality: 92,
      warnings: [],
      meanConfidence: opts.confidence ?? 88,
      highConfidenceRatio: 0.9,
      passes: 1,
      bestVariant: 'auto',
      psm: '4',
      needsReview: false,
      durationMs: 1200,
    },
  };
}

/** Open a fresh overlay and inject a synthetic OCRResult into showResult(). */
async function injectResult(sw, page, result) {
  await armOverlay(sw);
  await waitHost(page);
  await page.waitForTimeout(450);
  await sw.evaluate(async (res) => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (r) => {
        window.__QUICKOCR_INSTANCE__.showResult(r);
      },
      args: [res],
    });
  }, result);
  await page.waitForSelector('[data-quickocr="result"]');
  await page.waitForTimeout(80);
}

async function cardState(page) {
  return page.evaluate(() => {
    const root = document.getElementById('quickocr-host')?.shadowRoot;
    const res = root?.querySelector('[data-quickocr="result"]');
    if (!res) return null;
    const q = (s) => res.querySelector(s);
    const qa = (s) => [...res.querySelectorAll(s)];
    const rectOf = (node) => {
      if (!node) return null;
      const r = node.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    const body = q('.text');
    const selection = window.getSelection();
    const sel = selection && selection.rangeCount ? selection.toString() : '';
    return {
      classes: res.className,
      title: q('.result-title')?.textContent || '',
      confidence: q('.result-head .pill')?.textContent || '',
      counts: q('.counts-pill')?.textContent || '',
      format: q('.format-pill')?.textContent || '',
      formatKind: q('.format-pill')?.dataset.kind || '',
      pills: qa('.meta .pill').map((p) => p.textContent),
      text: body?.textContent || '',
      innerHtml: body?.innerHTML || '',
      lowWords: qa('.low-word').map((w) => ({ text: w.textContent, title: w.title })),
      legendHidden: q('.legend')?.hidden ?? true,
      legendText: q('.legend')?.textContent || '',
      tools: qa('.result-tools button').map((b) => ({ text: b.textContent, title: b.title, disabled: b.disabled, cls: b.className })),
      optionButtons: qa('.option-row .option-btn').map((b) => b.textContent),
      optionRowHidden: q('.option-row')?.hidden ?? true,
      footButtons: qa('.result-foot button').map((b) => ({ text: b.textContent, title: b.title, disabled: b.disabled })),
      copyState: q('.copy-state')?.classList.contains('visible')
        ? { tone: q('.copy-state').dataset.tone, text: q('.copy-state').textContent }
        : null,
      previewVisible: q('.preview-pane') ? getComputedStyle(q('.preview-pane')).display !== 'none' : false,
      previewSrc: q('.preview-pane img')?.getAttribute('src') || '',
      previewRect: rectOf(q('.preview-pane img')),
      textRect: rectOf(body),
      selection: sel,
      translationNoticeVisible: q('.notice-inline') ? !q('.notice-inline').hidden : false,
      translationNoticeText: q('.notice-inline')?.textContent || '',
      translationVisible: q('.translation-panel') ? !q('.translation-panel').hidden : false,
      translationTitle: q('.translation-title')?.textContent || '',
      translationText: q('.translation-text')?.textContent || '',
      reread: q('.reread-row')
        ? {
            profile: q('.reread-profile')?.value,
            language: q('.reread-language')?.value,
            button: q('.reread-row button')?.textContent,
            disabled: q('.reread-row button')?.disabled,
          }
        : null,
      pinActive: q('.pin-btn')?.classList.contains('active') || false,
    };
  });
}

async function hostState(page) {
  return page.evaluate(() => {
    const host = document.getElementById('quickocr-host');
    const root = host?.shadowRoot;
    if (!root) return { host: false };
    const q = (s) => root.querySelector(s);
    const stage = q('.stage');
    const lang = q('.lang-select');
    const historyPanel = q('.history-panel');
    const chip = q('.history-chip');
    const toast = q('.toast');
    const enhance = q('.size-enhance');
    return {
      host: true,
      stageClass: stage?.className || '',
      stagePointer: stage ? getComputedStyle(stage).pointerEvents : '',
      langValue: lang?.value || '',
      langOverridden: Boolean(lang?.classList.contains('overridden')),
      langVisible: lang ? lang.getBoundingClientRect().width > 20 : false,
      toast: toast?.classList.contains('visible') ? toast.textContent : '',
      enhanceHidden: enhance?.hidden ?? true,
      enhanceText: enhance?.textContent || '',
      sizeDims: q('.size-dims')?.textContent || '',
      historyChipText: chip?.textContent || '',
      historyOpen: Boolean(historyPanel?.classList.contains('visible')),
      historyItems: [...(root.querySelectorAll('.history-item') ?? [])].map((item) => ({
        text: item.querySelector('.history-text')?.textContent || '',
        meta: item.querySelector('.history-meta')?.textContent || '',
      })),
      historyEmpty: q('.history-empty')?.textContent || '',
    };
  });
}

/** Click a button inside the result card by exact trimmed text. */
async function clickCardButton(page, label) {
  const point = await page.evaluate((text) => {
    const root = document.getElementById('quickocr-host')?.shadowRoot;
    const card = root?.querySelector('[data-quickocr="result"]');
    if (!card) return null;
    const button = [...card.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
    if (!button) return null;
    const r = button.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, label);
  if (!point) throw new Error(`no card button "${label}"`);
  await page.mouse.click(point.x, point.y);
}

/** Click an option chip inside the open option row by exact text. */
async function clickCardOption(page, label) {
  const point = await page.evaluate((text) => {
    const root = document.getElementById('quickocr-host')?.shadowRoot;
    const card = root?.querySelector('[data-quickocr="result"]');
    const button = [...(card?.querySelectorAll('.option-row .option-btn') ?? [])].find(
      (b) => b.textContent.trim() === text,
    );
    if (!button) return null;
    const r = button.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, label);
  if (!point) throw new Error(`no option "${label}"`);
  await page.mouse.click(point.x, point.y);
}

async function waitForCard(page, predicate, arg, timeout = 5000) {
  await page.waitForFunction(predicate, arg, { timeout });
}

async function readClipboard(page) {
  // Windows normalises clipboard line endings to CRLF; compare in LF form.
  const text = await page.evaluate(() => navigator.clipboard.readText());
  return text.replace(/\r\n?/g, '\n');
}

async function downloadsOf(page, trigger) {
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), trigger()]);
  const filePath = await download.path();
  return { filename: download.suggestedFilename(), buffer: fs.readFileSync(filePath) };
}

/** Parse stored (uncompressed) ZIP entries from a .docx buffer. */
function parseStoredZip(buffer) {
  const entries = {};
  let offset = 0;
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8);
    const size = buffer.readUInt32LE(offset + 18);
    const nameLen = buffer.readUInt16LE(offset + 26);
    const extraLen = buffer.readUInt16LE(offset + 28);
    const name = buffer.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const start = offset + 30 + nameLen + extraLen;
    entries[name] = { method, data: buffer.subarray(start, start + size) };
    offset = start + size;
  }
  return entries;
}

function similarity(got, expected) {
  const norm = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  const a = norm(got);
  const b = norm(expected);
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

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

async function testSettings(context, sw, extId) {
  console.log('\nSettings: opt-in translation + learned corrections\n');
  await sw.evaluate(async () => chrome.storage.local.remove('ocrSettings'));
  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${extId}/settings.html`);
  await settings.waitForFunction(() => document.querySelectorAll('#language option').length > 5);
  const initial = await settings.evaluate(() => ({
    hasOptIn: Boolean(document.getElementById('translationOptIn')),
    optIn: document.getElementById('translationOptIn')?.checked,
    hasClear: Boolean(document.getElementById('clearCorrectionsBtn')),
    optInLabel: document.querySelector('label[for="translationOptIn"] b')?.textContent || '',
    optInDesc: document.querySelector('label[for="translationOptIn"] small')?.textContent || '',
    clearLabel: document.getElementById('clearCorrectionsBtn')?.textContent || '',
  }));
  check(
    'settings.translation-controls',
    initial.hasOptIn && initial.optIn === false && initial.hasClear && /opt-in/i.test(initial.optInLabel) && /Google Translate/.test(initial.optInDesc),
    JSON.stringify(initial),
  );

  // Localised labels in German.
  await settings.selectOption('#uiLanguage', 'de');
  await settings.waitForTimeout(150);
  const de = await settings.evaluate(() => ({
    optInLabel: document.querySelector('label[for="translationOptIn"] b')?.textContent || '',
    clearLabel: document.getElementById('clearCorrectionsBtn')?.textContent || '',
  }));
  check(
    'settings.german-new-controls',
    de.optInLabel === 'Online-Übersetzung (Opt-in)' && de.clearLabel === 'Gelernte Korrekturen löschen',
    JSON.stringify(de),
  );
  await settings.selectOption('#uiLanguage', 'en');
  await settings.waitForTimeout(150);

  await settings.click('label[for="translationOptIn"]');
  await settings.waitForFunction(async () => {
    const stored = (await chrome.storage.local.get('ocrSettings')).ocrSettings;
    return stored && stored.translationOptIn === true;
  });
  check('settings.opt-in-saved', true, 'translationOptIn=true saved');
  await settings.click('label[for="translationOptIn"]');
  await settings.waitForFunction(async () => {
    const stored = (await chrome.storage.local.get('ocrSettings')).ocrSettings;
    return stored && stored.translationOptIn === false;
  });
  check('settings.opt-in-can-be-disabled', true, 'translationOptIn=false saved');

  await sw.evaluate(async () => chrome.storage.local.set({ wordCorrections: { fixure: 'fixture' } }));
  settings.once('dialog', (dialog) => dialog.accept());
  await settings.click('#clearCorrectionsBtn');
  await settings.waitForFunction(async () => (await chrome.storage.local.get('wordCorrections')).wordCorrections === undefined);
  const toast = await settings.locator('#toast').innerText();
  check('settings.clear-corrections', /Learned corrections cleared/.test(toast), toast);
  await settings.close();
}

async function testLanguageOverride(sw, page) {
  console.log('\nPer-selection language override\n');
  await setPrefs(sw, { language: 'eng', autoRead: true, autoCopy: false });
  await go(page, '/german');
  await armOverlay(sw);
  await waitHost(page);
  await page.waitForTimeout(450);
  let host = await hostState(page);
  check(
    'lang.selector-always-visible',
    host.langVisible && host.langValue === 'eng' && !host.langOverridden,
    JSON.stringify({ visible: host.langVisible, value: host.langValue, overridden: host.langOverridden }),
  );

  await page.locator('.lang-select').selectOption('deu');
  await page.waitForTimeout(120);
  host = await hostState(page);
  check(
    'lang.override-chosen',
    host.langValue === 'deu' && host.langOverridden && host.toast.includes('German'),
    JSON.stringify({ value: host.langValue, overridden: host.langOverridden, toast: host.toast }),
  );

  const ps = page.locator('p');
  const first = await ps.nth(0).boundingBox();
  const last = await ps.nth(1).boundingBox();
  await drag(
    page,
    Math.min(first.x, last.x) - 14,
    Math.min(first.y, last.y) - 14,
    Math.max(first.x + first.width, last.x + last.width) + 14,
    Math.max(first.y + first.height, last.y + last.height) + 14,
  );
  const text = await waitForResult(page, 180000);
  const score = similarity(text, 'Guten Morgen Berlin Die Bestellung ist unterwegs');
  check('lang.override-used-for-read', score >= 0.8, `score=${score.toFixed(2)} got="${text.replace(/\s+/g, ' ').slice(0, 90)}"`);
  const stored = await getStorage(sw, 'ocrSettings');
  check('lang.settings-unchanged', stored && stored.language === 'eng', `stored.language=${stored?.language}`);

  // Reopening resets the override to the settings language.
  await closeOverlay(page);
  await armOverlay(sw);
  await waitHost(page);
  await page.waitForTimeout(450);
  host = await hostState(page);
  check(
    'lang.override-resets-on-reopen',
    host.langValue === 'eng' && !host.langOverridden,
    JSON.stringify({ value: host.langValue, overridden: host.langOverridden }),
  );
  await closeOverlay(page);
}

async function testEnhanceHint(sw, page) {
  console.log('\nPre-capture enhancement hint\n');
  await setPrefs(sw, { autoRead: false, snapMode: 'off', rememberSelection: false, showMagnifier: false });
  await go(page, '/enhance');
  await armOverlay(sw);
  await waitHost(page);
  await waitPrefetch(page);
  await page.waitForTimeout(350);
  const box = await page.locator('p').boundingBox();
  await dragAround(page, box, 8);
  await page.waitForFunction(
    () => {
      const el = document.getElementById('quickocr-host')?.shadowRoot?.querySelector('.size-enhance');
      return Boolean(el && !el.hidden && el.textContent.trim().length > 0);
    },
    undefined,
    { timeout: 8000 },
  );
  let host = await hostState(page);
  check(
    'enhance.hint-shown-with-steps',
    /^Will enhance:/.test(host.enhanceText) && /upscale/.test(host.enhanceText) && /contrast/.test(host.enhanceText),
    JSON.stringify({ hint: host.enhanceText, dims: host.sizeDims }),
  );
  check('enhance.dimensions-still-shown', /^\d+ × \d+$/.test(host.sizeDims), host.sizeDims);

  // All enhancements off: the hint says the original crop is used.
  await setPrefs(sw, {
    autoRead: false,
    snapMode: 'off',
    rememberSelection: false,
    showMagnifier: false,
    preprocess: {
      auto: false,
      upscale: 1,
      grayscale: false,
      contrastStretch: false,
      sharpen: false,
      binarize: false,
      invertIfNeeded: false,
    },
  });
  await armOverlay(sw);
  await waitHost(page);
  await waitPrefetch(page);
  await page.waitForTimeout(350);
  await dragAround(page, box, 8);
  await page.waitForFunction(
    () => {
      const el = document.getElementById('quickocr-host')?.shadowRoot?.querySelector('.size-enhance');
      return Boolean(el && !el.hidden && el.textContent.trim().length > 0);
    },
    undefined,
    { timeout: 8000 },
  );
  host = await hostState(page);
  check('enhance.hint-none', /No enhancement/.test(host.enhanceText), host.enhanceText);
  await closeOverlay(page);
  await setPrefs(sw, {});
}

async function testCorrections(sw, page) {
  console.log('\nLearned word corrections\n');
  await sw.evaluate(async () => chrome.storage.local.remove('wordCorrections'));
  await setPrefs(sw, { language: 'eng', autoRead: false, autoCopy: false });
  await go(page, '/fixure');
  await armOverlay(sw);
  await waitHost(page);
  await page.waitForTimeout(450);
  const box = await page.locator('p').boundingBox();
  await dragAround(page, box, 12);
  await page.keyboard.press('Enter');
  const firstText = await waitForResult(page, 150000);
  check('corrections.first-read-verbatim', /fixure/i.test(firstText), `got="${firstText.replace(/\s+/g, ' ').slice(0, 60)}"`);

  // Replace the selected text with the corrected sentence.
  await page.keyboard.type('Plain fixture text', { delay: 12 });
  await page.waitForFunction(
    () => {
      const t = document.getElementById('quickocr-host')?.shadowRoot?.querySelector('.toast.visible')?.textContent || '';
      return t.includes('Correction remembered');
    },
    undefined,
    { timeout: 5000 },
  );
  const toast = (await hostState(page)).toast;
  const saved = await getStorage(sw, 'wordCorrections');
  check(
    'corrections.learned-and-stored',
    saved && saved.fixure === 'fixture' && /fixure/.test(toast) && /fixture/.test(toast),
    JSON.stringify({ saved, toast }),
  );
  let card = await cardState(page);
  check('corrections.live-counts-after-edit', card.counts === '3 words · 18 characters · 1 line', card.counts);

  // Re-open the overlay and read the same spot again: the correction is applied automatically.
  await closeOverlay(page);
  await armOverlay(sw);
  await waitHost(page);
  await page.waitForTimeout(500);
  await dragAround(page, box, 12);
  await page.keyboard.press('Enter');
  const secondText = await waitForResult(page, 150000);
  card = await cardState(page);
  check(
    'corrections.applied-next-time',
    /Plain fixture text/.test(secondText) && !/fixure/i.test(secondText),
    `got="${secondText.replace(/\s+/g, ' ').slice(0, 60)}"`,
  );
  check(
    'corrections.applied-pill',
    card.pills.some((p) => p === 'Corrections applied: 1'),
    JSON.stringify(card.pills),
  );
  await closeOverlay(page);
  await sw.evaluate(async () => chrome.storage.local.remove('wordCorrections'));
}

async function testCountsUndoHighlights(sw, page) {
  console.log('\nResult card: counts, undo/redo, low-confidence highlights\n');
  await setPrefs(sw, {});
  await go(page, '/uniform');
  const previewPng = await page.screenshot({ clip: { x: 200, y: 300, width: 220, height: 44 } });
  const preview = `data:image/png;base64,${previewPng.toString('base64')}`;
  await injectResult(sw, page, makeResult('Hello wrld today', { wordConfidences: [96, 41, 93], previewDataUrl: preview }));
  let card = await cardState(page);
  check('counts.initial', card.counts === '3 words · 16 characters · 1 line', card.counts);
  check('counts.format-pill', card.format === 'Format: Text' && card.formatKind === 'text', card.format);
  check(
    'highlight.low-word',
    card.lowWords.length === 1 && card.lowWords[0].text === 'wrld' && card.lowWords[0].title.includes('41') && !card.legendHidden && /low confidence/i.test(card.legendText),
    JSON.stringify({ low: card.lowWords, legendHidden: card.legendHidden, legend: card.legendText }),
  );
  const undo = () => card.tools.find((t) => t.text === 'Undo');
  const redo = () => card.tools.find((t) => t.text === 'Redo');
  check('undo.initial-disabled', undo().disabled && redo().disabled, JSON.stringify({ undo: undo().disabled, redo: redo().disabled }));

  // Replace the selected text with "Alpha beta" (one grouped edit).
  await page.keyboard.type('Alpha beta', { delay: 10 });
  await waitForCard(page, () => document.getElementById('quickocr-host')?.shadowRoot?.querySelector('.counts-pill')?.textContent === '2 words · 10 characters · 1 line');
  card = await cardState(page);
  check('counts.after-typing', card.counts === '2 words · 10 characters · 1 line' && card.lowWords.length === 0 && !undo().disabled, JSON.stringify({ counts: card.counts, low: card.lowWords.length }));

  // Pause so the next edit becomes its own undo step; Shift+Enter inserts a newline.
  await page.waitForTimeout(750);
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('gamma', { delay: 10 });
  await waitForCard(page, () => document.getElementById('quickocr-host')?.shadowRoot?.querySelector('.counts-pill')?.textContent === '3 words · 16 characters · 2 lines');
  card = await cardState(page);
  check('counts.lines-newline', card.text === 'Alpha beta\ngamma' && card.counts === '3 words · 16 characters · 2 lines', JSON.stringify({ text: card.text, counts: card.counts }));

  await page.waitForTimeout(750);
  await clickCardButton(page, 'Undo');
  await page.waitForTimeout(120);
  card = await cardState(page);
  check('undo.button-step', card.text === 'Alpha beta' && card.counts === '2 words · 10 characters · 1 line' && !card.tools.find((t) => t.text === 'Redo').disabled, JSON.stringify({ text: card.text, counts: card.counts }));

  await clickCardButton(page, 'Undo');
  await page.waitForTimeout(120);
  card = await cardState(page);
  check(
    'undo.restores-highlights',
    card.text === 'Hello wrld today' && card.counts === '3 words · 16 characters · 1 line' && card.lowWords.length === 1 && undo().disabled,
    JSON.stringify({ text: card.text, low: card.lowWords.length, undoDisabled: undo().disabled }),
  );

  await clickCardButton(page, 'Redo');
  await page.waitForTimeout(120);
  await clickCardButton(page, 'Redo');
  await page.waitForTimeout(120);
  card = await cardState(page);
  check('redo.button-steps', card.text === 'Alpha beta\ngamma' && card.lowWords.length === 0 && redo().disabled, JSON.stringify({ text: card.text }));

  // Keyboard shortcuts Ctrl+Z / Ctrl+Shift+Z (focus stays in the card).
  await page.locator('[data-quickocr="result"] .text').focus();
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(120);
  card = await cardState(page);
  const afterUndoKey = card.text;
  await page.keyboard.press('Control+Shift+z');
  await page.waitForTimeout(120);
  card = await cardState(page);
  check(
    'undo.redo-keyboard',
    afterUndoKey === 'Alpha beta' && card.text === 'Alpha beta\ngamma',
    JSON.stringify({ afterUndoKey, afterRedo: card.text }),
  );
}

async function testFormatsCopyExport(sw, page, context) {
  console.log('\nFormat detection, Copy as, Send to, Export\n');
  await setPrefs(sw, {});
  await go(page, '/uniform');
  const tableText = 'Name    Amount    Status\nAlice   12.50    Paid\nBob   7.00    Due';
  await injectResult(sw, page, makeResult(tableText));
  let card = await cardState(page);
  check('format.table-detected', card.format === 'Format: Table (3×3)' && card.formatKind === 'table', card.format);

  // Copy as menu.
  await clickCardButton(page, 'Copy as');
  await page.waitForTimeout(100);
  card = await cardState(page);
  check(
    'copyas.menu-options',
    !card.optionRowHidden && JSON.stringify(card.optionButtons) === JSON.stringify(['Plain text', 'Markdown', 'One line']),
    JSON.stringify(card.optionButtons),
  );
  const expectedMarkdown = '| Name | Amount | Status |\n| --- | --- | --- |\n| Alice | 12.50 | Paid |\n| Bob | 7.00 | Due |';
  await clickCardOption(page, 'Markdown');
  await page.waitForTimeout(250);
  card = await cardState(page);
  const clipMd = await readClipboard(page);
  check('copyas.markdown-table', clipMd === expectedMarkdown && card.copyState?.text === 'Copied as Markdown.', JSON.stringify({ clip: clipMd.slice(0, 60), state: card.copyState }));

  await clickCardButton(page, 'Copy as');
  await page.waitForTimeout(80);
  await clickCardOption(page, 'One line');
  await page.waitForTimeout(250);
  card = await cardState(page);
  const clipOne = await readClipboard(page);
  check(
    'copyas.one-line',
    clipOne === 'Name Amount Status Alice 12.50 Paid Bob 7.00 Due' && card.copyState?.text === 'Copied as one line with spaces collapsed.',
    JSON.stringify({ clip: clipOne, state: card.copyState }),
  );

  await clickCardButton(page, 'Copy as');
  await page.waitForTimeout(80);
  await clickCardOption(page, 'Plain text');
  await page.waitForTimeout(250);
  card = await cardState(page);
  const clipPlain = await readClipboard(page);
  check('copyas.plain', clipPlain === tableText && card.copyState?.text === 'Copied as plain text.', JSON.stringify({ state: card.copyState }));

  // Export menu + downloads.
  await clickCardButton(page, 'Export');
  await page.waitForTimeout(100);
  card = await cardState(page);
  check(
    'export.menu-options',
    JSON.stringify(card.optionButtons) === JSON.stringify(['.txt', '.md', '.csv', '.docx']),
    JSON.stringify(card.optionButtons),
  );
  const csvDownload = await downloadsOf(page, () => clickCardOption(page, '.csv'));
  const csvText = csvDownload.buffer.toString('utf8');
  check(
    'export.csv-table',
    /\.csv$/.test(csvDownload.filename) && csvText === 'Name,Amount,Status\r\nAlice,12.50,Paid\r\nBob,7.00,Due\r\n',
    JSON.stringify({ filename: csvDownload.filename, csv: csvText }),
  );

  await clickCardButton(page, 'Export');
  await page.waitForTimeout(80);
  const mdDownload = await downloadsOf(page, () => clickCardOption(page, '.md'));
  check(
    'export.md-table',
    /\.md$/.test(mdDownload.filename) && mdDownload.buffer.toString('utf8') === expectedMarkdown,
    JSON.stringify({ filename: mdDownload.filename, body: mdDownload.buffer.toString('utf8').slice(0, 80) }),
  );

  await clickCardButton(page, 'Export');
  await page.waitForTimeout(80);
  const txtDownload = await downloadsOf(page, () => clickCardOption(page, '.txt'));
  check('export.txt', /\.txt$/.test(txtDownload.filename) && txtDownload.buffer.toString('utf8') === tableText, txtDownload.filename);

  await clickCardButton(page, 'Export');
  await page.waitForTimeout(80);
  const docxDownload = await downloadsOf(page, () => clickCardOption(page, '.docx'));
  const zip = parseStoredZip(docxDownload.buffer);
  const docXml = zip['word/document.xml']?.data.toString('utf8') || '';
  const entryNames = Object.keys(zip);
  check(
    'export.docx-valid-package',
    docxDownload.buffer.subarray(0, 4).toString('latin1') === 'PK\x03\x04' &&
      ['[Content_Types].xml', '_rels/.rels', 'word/document.xml', 'word/_rels/document.xml.rels'].every((name) => entryNames.includes(name)) &&
      docXml.startsWith('<?xml') &&
      docXml.includes('<w:t xml:space="preserve">Alice   12.50    Paid</w:t>') &&
      docXml.includes('<w:t xml:space="preserve">Bob   7.00    Due</w:t>'),
    JSON.stringify({ filename: docxDownload.filename, entries: entryNames, size: docxDownload.buffer.length }),
  );
  check('export.docx-lines-are-paragraphs', (docXml.match(/<w:p>/g) || []).length === 3, `paragraphs=${(docXml.match(/<w:p>/g) || []).length}`);

  // Code detection + Markdown fence.
  const codeText = 'def greet(name):\n    print("Hello", name)\n    return name';
  await injectResult(sw, page, makeResult(codeText));
  card = await cardState(page);
  check('format.code-detected', card.format === 'Format: Code (python)' && card.formatKind === 'code', card.format);
  await clickCardButton(page, 'Copy as');
  await page.waitForTimeout(80);
  await clickCardOption(page, 'Markdown');
  await page.waitForTimeout(250);
  const clipCode = await readClipboard(page);
  const expectedFence = '```python\ndef greet(name):\n    print("Hello", name)\n    return name\n```';
  check('copyas.code-fence', clipCode === expectedFence, clipCode.slice(0, 80));
  await clickCardButton(page, 'Export');
  await page.waitForTimeout(80);
  const codeMd = await downloadsOf(page, () => clickCardOption(page, '.md'));
  check('export.md-code-fence', codeMd.buffer.toString('utf8') === expectedFence, codeMd.filename);

  // Live format detection follows edits.
  await page.locator('[data-quickocr="result"] .text').focus();
  await page.keyboard.type('const answer = 42;', { delay: 8 });
  await waitForCard(page, () => document.getElementById('quickocr-host')?.shadowRoot?.querySelector('.format-pill')?.textContent === 'Format: Code (javascript)');
  card = await cardState(page);
  check('format.live-update', card.format === 'Format: Code (javascript)', card.format);

  // Send to → clipboard manager copies the current text.
  await clickCardButton(page, 'Send to');
  await page.waitForTimeout(100);
  card = await cardState(page);
  check(
    'send.menu-options',
    card.optionButtons.includes('Clipboard manager') && card.optionButtons.includes('Email') && card.optionButtons.includes('Note tab'),
    JSON.stringify(card.optionButtons),
  );
  await clickCardOption(page, 'Clipboard manager');
  await page.waitForTimeout(250);
  card = await cardState(page);
  const clipSent = await readClipboard(page);
  check(
    'send.clipboard-manager',
    clipSent === 'const answer = 42;' && card.copyState?.text === 'Copied – available to your clipboard manager.',
    JSON.stringify({ clipSent, state: card.copyState }),
  );

  // Send to → note tab opens a standalone editable note page.
  await clickCardButton(page, 'Send to');
  await page.waitForTimeout(80);
  let notePage = null;
  try {
    [notePage] = await Promise.all([context.waitForEvent('page', { timeout: 4000 }), clickCardOption(page, 'Note tab')]);
    await notePage.waitForLoadState('domcontentloaded');
    const noteValue = await notePage.locator('textarea').inputValue();
    check('send.note-tab', noteValue === 'const answer = 42;', JSON.stringify({ value: noteValue }));
  } catch (error) {
    check('send.note-tab', false, String(error.message || error).split('\n')[0]);
  } finally {
    if (notePage) await notePage.close().catch(() => null);
    await page.bringToFront();
  }
  // Send to → share sheet is offered only when the browser supports navigator.share.
  await clickCardButton(page, 'Send to');
  await page.waitForTimeout(80);
  card = await cardState(page);
  const hasShare = await sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => typeof navigator.share === 'function',
    });
    return Boolean(res?.result);
  });
  check(
    'send.share-conditional',
    hasShare === card.optionButtons.includes('Share…'),
    JSON.stringify({ browserSupportsShare: hasShare, options: card.optionButtons }),
  );
  await clickCardButton(page, 'Send to'); // close options
}

async function testSideBySide(sw, page) {
  console.log('\nSide-by-side image\n');
  await setPrefs(sw, {});
  await go(page, '/uniform');
  const png = await page.screenshot({ clip: { x: 200, y: 300, width: 220, height: 44 } });
  const preview = `data:image/png;base64,${png.toString('base64')}`;
  await injectResult(sw, page, makeResult('Synthetic card tests', { previewDataUrl: preview }));
  let card = await cardState(page);
  check('side.initial-collapsed', !card.classes.includes('wide') && !card.previewVisible && card.tools.some((t) => t.text === 'Side by side' && !t.disabled), JSON.stringify({ cls: card.classes, preview: card.previewVisible }));

  await clickCardButton(page, 'Side by side');
  await page.waitForTimeout(150);
  card = await cardState(page);
  check(
    'side.expanded',
    card.classes.includes('wide') && card.previewVisible && card.previewSrc === preview && card.tools.some((t) => t.text === 'Hide image' && t.cls.includes('active')),
    JSON.stringify({ cls: card.classes, preview: card.previewVisible }),
  );
  check(
    'side.actually-side-by-side',
    card.previewRect && card.textRect && card.previewRect.right <= card.textRect.left + 1 && card.previewRect.width > 20,
    JSON.stringify({ preview: card.previewRect, text: card.textRect }),
  );

  await clickCardButton(page, 'Hide image');
  await page.waitForTimeout(150);
  card = await cardState(page);
  check('side.collapsed-again', !card.classes.includes('wide') && !card.previewVisible && card.tools.some((t) => t.text === 'Side by side'), JSON.stringify({ cls: card.classes, preview: card.previewVisible }));
}

async function testPin(sw, page) {
  console.log('\nPinned result card\n');
  await setPrefs(sw, {});
  await go(page, '/plain');
  await injectResult(sw, page, makeResult('Pinned card text'));
  let host = await hostState(page);
  check('pin.stage-blocks-initially', host.stagePointer !== 'none', host.stagePointer);

  await page.locator('[data-quickocr="result"] .pin-btn').click();
  await page.waitForTimeout(150);
  host = await hostState(page);
  let card = await cardState(page);
  check(
    'pin.activated',
    card.classes.includes('pinned') && card.pinActive && host.stagePointer === 'none' && /pinned/i.test(host.toast),
    JSON.stringify({ cls: card.classes, pinActive: card.pinActive, stagePointer: host.stagePointer, toast: host.toast }),
  );

  // Click the page button beneath the pinned card.
  const btn = await page.locator('#page-btn').boundingBox();
  await page.mouse.click(btn.x + btn.width / 2, btn.y + btn.height / 2);
  await page.waitForTimeout(150);
  const count = await page.locator('#click-count').innerText();
  card = await cardState(page);
  check('pin.page-is-clickable', count === '1' && card !== null, JSON.stringify({ count, cardStillOpen: card !== null }));

  // Typing into a page input while pinned: keys (m, s, Enter) must not be stolen by the overlay.
  const input = await page.locator('#page-input').boundingBox();
  await page.mouse.click(input.x + 20, input.y + input.height / 2);
  await page.keyboard.type('ms', { delay: 20 });
  await page.keyboard.press('Enter');
  await page.waitForTimeout(150);
  const inputValue = await page.locator('#page-input').inputValue();
  card = await cardState(page);
  const afterTyping = await hostState(page);
  check(
    'pin.page-input-gets-keys',
    inputValue === 'ms' && card !== null && afterTyping.host && afterTyping.langValue === 'eng',
    JSON.stringify({ inputValue, cardOpen: card !== null, lang: afterTyping.langValue }),
  );

  // Unpin from the card.
  await page.locator('[data-quickocr="result"] .pin-btn').click();
  await page.waitForTimeout(150);
  host = await hostState(page);
  card = await cardState(page);
  check(
    'pin.deactivated',
    card && !card.classes.includes('pinned') && !card.pinActive && host.stagePointer !== 'none' && /unpinned/i.test(host.toast),
    JSON.stringify({ cls: card?.classes, stagePointer: host.stagePointer, toast: host.toast }),
  );
}

async function testHistory(sw, page) {
  console.log('\nHistory of recent reads\n');
  await sw.evaluate(async () => chrome.storage.local.remove('readHistory'));
  await setPrefs(sw, {});
  await go(page, '/uniform');
  await injectResult(sw, page, makeResult('First history entry'));
  await injectResult(sw, page, makeResult('Second history entry'));
  let host = await hostState(page);
  check('history.chip-count', host.historyChipText === 'History (2)', host.historyChipText);

  // Persisted across closing/reopening the overlay.
  await closeOverlay(page);
  await armOverlay(sw);
  await waitHost(page);
  await page.waitForTimeout(450);
  host = await hostState(page);
  check('history.persists-reopen', host.historyChipText === 'History (2)', host.historyChipText);

  await page.locator('.history-chip').click();
  await page.waitForTimeout(150);
  host = await hostState(page);
  check(
    'history.panel-newest-first',
    host.historyOpen && host.historyItems.length === 2 && host.historyItems[0].text === 'Second history entry' && host.historyItems[1].text === 'First history entry' && /words?/.test(host.historyItems[0].meta),
    JSON.stringify(host.historyItems),
  );

  // One-click copy of the older entry.
  const copyPoint = await page.evaluate(() => {
    const root = document.getElementById('quickocr-host').shadowRoot;
    const item = root.querySelectorAll('.history-item')[1];
    const btn = item.querySelector('.history-copy');
    const r = btn.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await page.mouse.click(copyPoint.x, copyPoint.y);
  await page.waitForTimeout(300);
  const clip = await readClipboard(page);
  host = await hostState(page);
  check(
    'history.copy-older-entry',
    clip === 'First history entry' && host.toast.includes('Copied “First history entry” from history.'),
    JSON.stringify({ clip, toast: host.toast }),
  );

  // Clear history.
  const clearPoint = await page.evaluate(() => {
    const root = document.getElementById('quickocr-host').shadowRoot;
    const btn = root.querySelector('.history-head .btn');
    const r = btn.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await page.mouse.click(clearPoint.x, clearPoint.y);
  await page.waitForTimeout(200);
  host = await hostState(page);
  const stored = await getStorage(sw, 'readHistory');
  check(
    'history.clear',
    host.historyItems.length === 0 &&
      /No reads yet/.test(host.historyEmpty) &&
      host.historyChipText === 'History' &&
      (stored === undefined || (Array.isArray(stored) && stored.length === 0)),
    JSON.stringify({ items: host.historyItems.length, chip: host.historyChipText, stored }),
  );
  await closeOverlay(page);
}

async function testTranslate(sw, page) {
  console.log('\nTranslation (explicit opt-in)\n');
  await setPrefs(sw, { translationOptIn: false });
  await go(page, '/uniform');
  await injectResult(sw, page, makeResult('Hello world'));
  await page.evaluate(() => {
    const root = document.getElementById('quickocr-host').shadowRoot;
    const sel = root.querySelector('.translate-target');
    sel.value = 'de';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await clickCardButton(page, 'Translate');
  await page.waitForFunction(() => {
    const el = document.getElementById('quickocr-host')?.shadowRoot?.querySelector('.notice-inline');
    return Boolean(el && !el.hidden);
  }, undefined, { timeout: 5000 });
  let card = await cardState(page);
  check(
    'translate.opt-in-gate',
    card.translationNoticeVisible &&
      /Online translation is off/.test(card.translationNoticeText) &&
      /Open settings/.test(card.translationNoticeText) &&
      !card.translationVisible,
    JSON.stringify({ notice: card.translationNoticeText, panel: card.translationVisible }),
  );

  // Enable opt-in in storage (SW reads it per request) and stub the network endpoint.
  await setPrefs(sw, { translationOptIn: true });
  await sw.evaluate(() => {
    globalThis.__qoOrigFetch = globalThis.fetch;
    globalThis.__qoTranslateCalls = [];
    globalThis.fetch = async (url) => {
      globalThis.__qoTranslateCalls.push(String(url));
      return new Response(JSON.stringify([[['Hallo Welt', 'Hello world', null, null, 10]], null, 'en']), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
  });
  try {
    await clickCardButton(page, 'Translate');
    await page.waitForFunction(() => {
      const el = document.getElementById('quickocr-host')?.shadowRoot?.querySelector('.translation-panel');
      return Boolean(el && !el.hidden);
    }, undefined, { timeout: 5000 });
    card = await cardState(page);
    const calls = await sw.evaluate(() => globalThis.__qoTranslateCalls);
    check(
      'translate.endpoint-and-panel',
      card.translationVisible &&
        card.translationTitle === 'Translation · German' &&
        card.translationText === 'Hallo Welt' &&
        calls.length === 1 &&
        calls[0].includes('tl=de') &&
        calls[0].includes('q=Hello%20world'),
      JSON.stringify({ title: card.translationTitle, text: card.translationText, calls }),
    );
    check('translate.opt-in-notice-hidden-after-success', !card.translationNoticeVisible, String(card.translationNoticeVisible));

    await clickCardButton(page, 'Copy translation');
    await page.waitForTimeout(250);
    card = await cardState(page);
    const clip = await readClipboard(page);
    check('translate.copy', clip === 'Hallo Welt' && card.copyState?.text === 'Translation copied to clipboard.', JSON.stringify({ clip, state: card.copyState }));

    await clickCardButton(page, 'Use translation');
    await page.waitForTimeout(200);
    card = await cardState(page);
    check(
      'translate.use-replaces-text',
      card.text === 'Hallo Welt' && !card.translationVisible && card.counts === '2 words · 10 characters · 1 line',
      JSON.stringify({ text: card.text, panel: card.translationVisible, counts: card.counts }),
    );
  } finally {
    await sw.evaluate(() => {
      if (globalThis.__qoOrigFetch) globalThis.fetch = globalThis.__qoOrigFetch;
    });
  }
  await closeOverlay(page);
  await setPrefs(sw, {});
}

async function testReread(sw, page) {
  console.log('\nBatch re-read with another content type\n');
  await sw.evaluate(async () => chrome.storage.local.remove('readHistory'));
  await setPrefs(sw, { language: 'eng', autoRead: false, autoCopy: false });
  await go(page, '/plain');
  await armOverlay(sw);
  await waitHost(page);
  await page.waitForTimeout(450);
  const box = await page.locator('#txt').boundingBox();
  await dragAround(page, box, 10);
  await page.keyboard.press('Enter');
  const first = await waitForResult(page, 150000);
  let card = await cardState(page);
  check(
    'reread.row-initial',
    /Plain fixture text/.test(first) && card.reread && card.reread.profile === 'auto' && card.reread.language === 'eng' && card.reread.button === 'Read again',
    JSON.stringify({ text: first, reread: card.reread }),
  );
  check('reread.history-one', (await hostState(page)).historyChipText === 'History (1)', (await hostState(page)).historyChipText);

  await page.locator('.reread-profile').selectOption('code');
  await page.locator('.reread-row button').click();
  await page.waitForFunction(
    () => document.getElementById('quickocr-host')?.shadowRoot?.querySelector('.history-chip')?.textContent === 'History (2)',
    undefined,
    { timeout: 60000 },
  );
  await page.waitForTimeout(250);
  card = await cardState(page);
  const text = (await page.locator('[data-quickocr="result"] .text').innerText()).trim();
  const internal = await sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const inst = window.__QUICKOCR_INSTANCE__;
        return { profile: inst.lastCapture?.profile, language: inst.lastCapture?.language, phase: inst.phase };
      },
    });
    return res?.result;
  });
  check(
    'reread.uses-new-profile',
    /Plain fixture text/.test(text) &&
      card.reread &&
      card.reread.profile === 'code' &&
      internal.profile === 'code' &&
      internal.phase === 'result' &&
      /Rich text|Read again/.test(card.reread.button),
    JSON.stringify({ text, reread: card.reread, internal }),
  );
  check('reread.adds-history-entry', (await hostState(page)).historyChipText === 'History (2)', (await hostState(page)).historyChipText);

  // Re-read into another language without a settings change (German page, override in re-read row).
  await closeOverlay(page);
  await go(page, '/german');
  await armOverlay(sw);
  await waitHost(page);
  await page.waitForTimeout(450);
  const ps = page.locator('p');
  const firstBox = await ps.nth(0).boundingBox();
  const lastBox = await ps.nth(1).boundingBox();
  await drag(
    page,
    Math.min(firstBox.x, lastBox.x) - 14,
    Math.min(firstBox.y, lastBox.y) - 14,
    Math.max(firstBox.x + firstBox.width, lastBox.x + lastBox.width) + 14,
    Math.max(firstBox.y + firstBox.height, lastBox.y + lastBox.height) + 14,
  );
  await page.keyboard.press('Enter');
  await waitForResult(page, 150000);
  await page.locator('.reread-language').selectOption('deu');
  await page.locator('.reread-row button').click();
  await page.waitForFunction(
    () => {
      const root = document.getElementById('quickocr-host')?.shadowRoot;
      const row = root?.querySelector('.reread-row');
      return Boolean(row && row.querySelector('.reread-language')?.value === 'deu' && !row.querySelector('button')?.disabled && !root.querySelector('.result.busy'));
    },
    undefined,
    { timeout: 60000 },
  );
  await page.waitForTimeout(400);
  const germanText = (await page.locator('[data-quickocr="result"] .text').innerText()).trim();
  const score = similarity(germanText, 'Guten Morgen Berlin Die Bestellung ist unterwegs');
  check('reread.language-change', score >= 0.8, `score=${score.toFixed(2)} got="${germanText.replace(/\s+/g, ' ').slice(0, 90)}"`);
  await closeOverlay(page);
  await setPrefs(sw, {});
}

async function testSponsor(context, sw, extId, page) {
  console.log('\nSponsor buttons (settings + result card)\n');
  await setPrefs(sw, { historyEnabled: false });
  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${extId}/settings.html`);
  await settings.waitForFunction(() => document.querySelectorAll('#language option').length > 5);
  const settingsSponsor = await settings.evaluate(() => {
    const card = document.querySelector('[data-quickocr-about="developer"]');
    const btn = card?.querySelector('.sponsor-btn');
    return {
      href: btn?.getAttribute('href') || '',
      text: (btn?.textContent || '').replace(/\s+/g, ' ').trim(),
      note: card?.querySelector('.about-support-note')?.textContent || '',
      linkRow: Boolean(card?.querySelector('.about-link-row a[href="https://github.com/sponsors/malikrajat"]')),
      footer: (document.querySelector('footer a[href="https://github.com/sponsors/malikrajat"]')?.textContent || '').replace(/\s+/g, ' ').trim(),
    };
  });
  check(
    'sponsor.settings-button',
    settingsSponsor.href === 'https://github.com/sponsors/malikrajat' &&
      settingsSponsor.text === 'Sponsor on GitHub' &&
      /GitHub Sponsors/.test(settingsSponsor.note) &&
      settingsSponsor.linkRow &&
      settingsSponsor.footer === '♥ Sponsor',
    JSON.stringify(settingsSponsor),
  );
  await settings.close();

  await go(page, '/uniform');
  await injectResult(sw, page, makeResult('Sponsor button fixture'));
  const sponsor = await page.evaluate(() => {
    const root = document.getElementById('quickocr-host')?.shadowRoot;
    const b = root?.querySelector('.result-foot .sponsor-btn');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    const style = getComputedStyle(b);
    return {
      text: (b.textContent || '').trim(),
      title: b.title,
      hasHeart: Boolean(b.querySelector('svg')),
      background: style.backgroundColor,
      color: style.color,
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
    };
  });
  check(
    'sponsor.result-card-button',
    Boolean(sponsor) &&
      sponsor.text === 'Sponsor' &&
      sponsor.title === 'Sponsor QuickOCR on GitHub Sponsors' &&
      sponsor.hasHeart &&
      sponsor.background === 'rgb(191, 57, 137)' &&
      sponsor.color === 'rgb(255, 255, 255)',
    JSON.stringify(sponsor),
  );

  if (sponsor) {
    const opened = context.waitForEvent('page', { timeout: 10000 }).catch(() => null);
    await page.mouse.click(sponsor.x, sponsor.y);
    const sponsorTab = await opened;
    let sponsorUrl = '';
    if (sponsorTab) {
      await sponsorTab.waitForURL(/^https:\/\/github\.com\/sponsors\/malikrajat\/?$/, { timeout: 15000 }).catch(() => undefined);
      sponsorUrl = sponsorTab.url();
      await sponsorTab.close().catch(() => undefined);
    }
    await page.bringToFront();
    check(
      'sponsor.click-opens-github-sponsors',
      /^https:\/\/github\.com\/sponsors\/malikrajat\/?$/.test(sponsorUrl),
      sponsorUrl,
    );
  }
  await closeOverlay(page);
  await setPrefs(sw, {});
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const testDist = prepareTestDist(root);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, ORIGIN);
    const html = fixtures[url.pathname] || fixtures['/uniform'];
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

  const userDir = path.join(root, '.e2e-profile');
  fs.rmSync(userDir, { recursive: true, force: true });
  const context = await chromium.launchPersistentContext(userDir, {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${testDist}`, `--load-extension=${testDist}`, '--no-first-run', '--accept-downloads'],
    viewport: { width: 1280, height: 900 },
    acceptDownloads: true,
  });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: ORIGIN });

  try {
    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceWorker', { timeout: 15000 });
    const extId = new URL(sw.url()).host;
    await sw.evaluate(async () => {
      const tabs = await chrome.tabs.query({});
      for (const tab of tabs) if (tab.url && tab.url.includes('settings.html')) await chrome.tabs.remove(tab.id);
      await chrome.storage.local.set({ walkthroughSeen: true });
    });
    const page = await context.newPage();
    page.on('pageerror', (e) => console.log('[pageerror]', e.message));
    await page.goto(`${ORIGIN}/uniform`);
    await page.bringToFront();

    const steps = [
      ['settings', () => testSettings(context, sw, extId)],
      ['language-override', () => testLanguageOverride(sw, page)],
      ['enhance-hint', () => testEnhanceHint(sw, page)],
      ['corrections', () => testCorrections(sw, page)],
      ['counts', () => testCountsUndoHighlights(sw, page)],
      ['formats', () => testFormatsCopyExport(sw, page, context)],
      ['side', () => testSideBySide(sw, page)],
      ['pin', () => testPin(sw, page)],
      ['history', () => testHistory(sw, page)],
      ['translate', () => testTranslate(sw, page)],
      ['reread', () => testReread(sw, page)],
      ['sponsor', () => testSponsor(context, sw, extId, page)],
    ];
    for (const [name, run] of steps) {
      if (!want(name)) continue;
      try {
        await run();
      } catch (error) {
        check(`${name}.completed`, false, String(error && error.message ? error.message : error).split('\n')[0]);
        await closeOverlay(page).catch(() => null);
      }
    }
  } finally {
    await context.close();
    server.close();
  }

  const failed = report.filter((r) => !r.pass);
  console.log(`\n${report.length - failed.length}/${report.length} checks passed${failed.length ? `; ${failed.length} failed` : ''}`);
  if (failed.length) {
    console.log('Failed checks:');
    for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('result features e2e failed:', error);
  process.exitCode = 1;
});
