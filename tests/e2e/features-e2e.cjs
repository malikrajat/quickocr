/**
 * Feature end-to-end checks for QuickOCR 1.1 in real Chromium:
 *   - UI localisation (English / German / Hindi) in settings and overlay
 *   - snap to text lines / text blocks (+ Alt bypass)
 *   - magnifier loupe
 *   - remembered last selection per page
 *   - keyboard-only quick read + Ctrl+Arrows resizing
 *   - multi-area capture (add, remove, combine)
 *   - full window capture and full page capture with one action
 *   - built-in German and Hindi OCR models
 *
 *   pnpm build && node tests/e2e/features-e2e.cjs
 *
 * QUICKOCR_ONLY=snap,loupe,... runs a subset; QUICKOCR_FEATURES_DEBUG=1 logs
 * browser console output. Set QUICKOCR_PLAYWRIGHT if Playwright is not in the
 * default sibling location.
 */

const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');

const root = path.join(__dirname, '..', '..');
const dist = path.join(root, 'dist');
const PORT = 5065;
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
const DEBUG = Boolean(process.env.QUICKOCR_FEATURES_DEBUG);

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

const page = (body, extra = '') =>
  `<!doctype html><meta charset="utf-8"><title>QuickOCR feature fixture</title><body style="margin:0;width:1280px;height:900px;position:relative;background:#fff;overflow:hidden">${body}${extra}</body>`;

const fixtures = {
  '/snap': page(`
    <p id="snap-line" style="position:absolute;left:200px;top:120px;margin:0;font:400 24px/1.4 Arial,sans-serif;color:#111;white-space:nowrap">Snap to this single line</p>
    <div id="snap-block" style="position:absolute;left:200px;top:320px;width:430px;font:400 22px/1.5 Arial,sans-serif;color:#111">First line of the paragraph<br>Second line of the paragraph<br>Third line of the paragraph</div>
    <p style="position:absolute;left:820px;top:720px;margin:0;font:400 24px Arial,sans-serif;color:#111">Unrelated far text</p>
  `),
  '/loupe': page(`
    <p style="position:absolute;left:80px;top:80px;margin:0;font:700 30px Arial,sans-serif;color:#111">Loupe fixture text</p>
  `),
  '/remember': page(`
    <p style="position:absolute;left:200px;top:205px;margin:0;font:700 28px Arial,sans-serif;color:#111;white-space:nowrap">Remembered selection works</p>
    <p style="position:absolute;left:200px;top:300px;margin:0;font:400 24px Arial,sans-serif;color:#111">Some other text below</p>
  `),
  '/keyboard-keys': page(`
    <p style="position:absolute;left:120px;top:120px;margin:0;font:400 24px Arial,sans-serif;color:#111">Keyboard fixture</p>
  `),
  '/keyboard-read': page(`
    <div style="position:absolute;left:380px;top:400px;width:520px;text-align:center;font:700 28px Arial,sans-serif;color:#111">Keyboard quick read works</div>
  `),
  '/multi': page(`
    <p id="m1" style="position:absolute;left:60px;top:70px;width:520px;margin:0;font:700 30px Arial,sans-serif;color:#111;white-space:nowrap">Alpha region confirmed</p>
    <p id="m2" style="position:absolute;left:660px;top:70px;width:540px;margin:0;font:700 30px Arial,sans-serif;color:#111;white-space:nowrap">Beta region removed</p>
    <p id="m3" style="position:absolute;left:60px;top:320px;width:520px;margin:0;font:700 30px Arial,sans-serif;color:#111;white-space:nowrap">Gamma region stays</p>
  `),
  '/window': page(`
    <p style="position:absolute;left:70px;top:70px;width:540px;margin:0;font:700 30px Arial,sans-serif;color:#111;white-space:nowrap">Window capture top left</p>
    <p style="position:absolute;left:680px;top:70px;width:560px;margin:0;font:700 30px Arial,sans-serif;color:#111;white-space:nowrap">Window capture top right</p>
    <p style="position:absolute;left:70px;top:440px;width:560px;margin:0;font:700 30px Arial,sans-serif;color:#111;white-space:nowrap">Window capture bottom left</p>
    <p style="position:absolute;left:680px;top:440px;width:560px;margin:0;font:700 30px Arial,sans-serif;color:#111;white-space:nowrap">Window capture bottom right</p>
  `),
  '/tall': `<!doctype html><meta charset="utf-8"><title>QuickOCR tall fixture</title>
    <style>body{margin:0;width:1280px;height:2500px;position:relative;background:#fff;color:#111;font-family:Arial,sans-serif}</style>
    <header id="fixed-header" style="position:fixed;top:0;left:0;right:0;height:46px;padding:8px 20px;box-sizing:border-box;background:#fff;font:700 24px Arial,sans-serif;z-index:10">Fixed site header</header>
    <p style="position:absolute;left:80px;top:120px;margin:0;font:700 30px Arial,sans-serif;white-space:nowrap">Beginning of the long page</p>
    <p style="position:absolute;left:80px;top:1120px;margin:0;font:700 30px Arial,sans-serif;white-space:nowrap">Middle section marker here</p>
    <p style="position:absolute;left:80px;top:2320px;margin:0;font:700 30px Arial,sans-serif;white-space:nowrap">Ending of the long page</p>`,
  '/german': page(`
    <p style="position:absolute;left:120px;top:160px;margin:0;font:700 32px Arial,sans-serif;color:#111;white-space:nowrap">Guten Morgen Berlin</p>
    <p style="position:absolute;left:120px;top:220px;margin:0;font:700 32px Arial,sans-serif;color:#111;white-space:nowrap">Die Bestellung ist unterwegs</p>
  `),
  '/hindi': page(`
    <p style="position:absolute;left:120px;top:160px;margin:0;font:700 34px "Nirmala UI","Noto Sans Devanagari",sans-serif;color:#111;white-space:nowrap">नमस्ते भारत</p>
    <p style="position:absolute;left:120px;top:230px;margin:0;font:700 34px "Nirmala UI","Noto Sans Devanagari",sans-serif;color:#111;white-space:nowrap">यह हिंदी परीक्षण है</p>
  `),
  '/de': page(`
    <p style="position:absolute;left:200px;top:220px;margin:0;font:700 30px Arial,sans-serif;color:#111;white-space:nowrap">Deutsche Oberfläche funktioniert</p>
  `),
  '/plain': page(`
    <p style="position:absolute;left:200px;top:200px;margin:0;font:700 28px Arial,sans-serif;color:#111;white-space:nowrap">Plain fixture text</p>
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
  showMagnifier: true,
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
}

async function go(page, route) {
  await page.goto(`${ORIGIN}${route}`);
  await page.bringToFront();
  await page.waitForTimeout(80);
}

async function armOverlay(sw, { multi = false, capture = null } = {}) {
  await sw.evaluate(
    async ({ multi, capture }) => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const id = tab.id;
      const [loaded] = await chrome.scripting.executeScript({
        target: { tabId: id },
        func: () => Boolean(window.__QUICKOCR_LOADED__),
      });
      if (loaded?.result) {
        const msg = capture
          ? { type: 'OCR_CAPTURE', target: 'content', mode: capture }
          : { type: 'OCR_ARM', target: 'content', multi };
        await chrome.tabs.sendMessage(id, msg).catch(() => null);
      } else {
        const action = capture ? { kind: 'capture', mode: capture } : { kind: 'select', multi };
        await chrome.scripting.executeScript({
          target: { tabId: id },
          func: (a) => {
            window.__QUICKOCR_PENDING_ACTION__ = a;
          },
          args: [action],
        });
        await chrome.scripting.executeScript({ target: { tabId: id }, files: ['content-selection.js'] });
      }
    },
    { multi, capture },
  );
}

async function overlayState(page) {
  return page.evaluate(() => {
    const host = document.getElementById('quickocr-host');
    const root = host?.shadowRoot;
    if (!root) return { host: false };
    const q = (s) => root.querySelector(s);
    const box = q('.box');
    const parse = (node) => {
      if (!node) return null;
      return {
        left: parseFloat(node.style.left) || 0,
        top: parseFloat(node.style.top) || 0,
        width: parseFloat(node.style.width) || 0,
        height: parseFloat(node.style.height) || 0,
      };
    };
    const result = q('[data-quickocr="result"]');
    return {
      host: true,
      hostStyle: host.getAttribute('style') || '',
      stage: q('.stage')?.className || '',
      boxVisible: Boolean(box?.classList.contains('visible')),
      box: parse(box),
      hintVisible: Boolean(q('.hint')?.classList.contains('visible')),
      hintText: q('.hint')?.textContent || '',
      toastText: q('.toast')?.textContent || '',
      toastVisible: Boolean(q('.toast')?.classList.contains('visible')),
      barVisible: Boolean(q('.bar')?.classList.contains('visible')),
      barText: q('.bar')?.textContent || '',
      barButtons: [...(root.querySelectorAll('.bar button') ?? [])].map((b) => b.textContent.trim()),
      snapV: q('.snap-guide.v') ? getComputedStyle(q('.snap-guide.v')).display !== 'none' : false,
      snapH: q('.snap-guide.h') ? getComputedStyle(q('.snap-guide.h')).display !== 'none' : false,
      snapVLeft: q('.snap-guide.v') ? parseFloat(q('.snap-guide.v').style.left) : null,
      snapHTop: q('.snap-guide.h') ? parseFloat(q('.snap-guide.h').style.top) : null,
      loupeVisible: Boolean(q('.loupe')?.classList.contains('visible')),
      loupeMeta: q('.loupe-meta')?.textContent || '',
      areas: [...(root.querySelectorAll('.marea') ?? [])].map((a) => ({
        left: parseFloat(a.style.left),
        top: parseFloat(a.style.top),
        width: parseFloat(a.style.width),
        height: parseFloat(a.style.height),
        badge: a.querySelector('.marea-badge')?.textContent || '',
      })),
      progressVisible: Boolean(q('.progress')?.classList.contains('visible')),
      progressText: q('.progress')?.textContent || '',
      resultVisible: Boolean(result),
      resultTitle: result?.querySelector('.result-title')?.textContent || '',
      resultConfidence: result?.querySelector('.result-head .pill')?.textContent || '',
      resultPills: [...(result?.querySelectorAll('.meta .pill') ?? [])].map((p) => p.textContent),
      resultButtons: [...(result?.querySelectorAll('.result-foot button') ?? [])].map((b) => ({
        text: b.textContent.trim(),
        disabled: b.disabled,
      })),
      resultPrimaryHtml: result?.querySelector('.btn-primary')?.textContent || '',
    };
  });
}

async function waitFor(page, fn, arg, timeout = 8000) {
  await page.waitForFunction(fn, arg, { timeout });
}

async function waitForBox(page, timeout = 8000) {
  await waitFor(
    page,
    () => {
      const root = document.getElementById('quickocr-host')?.shadowRoot;
      return Boolean(root?.querySelector('.box.visible'));
    },
    undefined,
    timeout,
  );
}

async function waitForResult(page, timeout = 180000) {
  await page.waitForSelector('[data-quickocr="result"]', { timeout });
  return (await page.locator('[data-quickocr="result"] .text').innerText()).trim();
}

async function drag(page, x1, y1, x2, y2, { alt = false, hold = false } = {}) {
  if (alt) await page.keyboard.down('Alt');
  await page.mouse.move(x1, y1);
  await page.mouse.down();
  await page.mouse.move(x2, y2, { steps: 8 });
  if (hold) return;
  await page.mouse.up();
  if (alt) await page.keyboard.up('Alt');
}

async function releaseDrag(page, alt = false) {
  await page.mouse.up();
  if (alt) await page.keyboard.up('Alt');
}

async function dragAround(page, box, pad = 8, opts = {}) {
  await drag(page, box.x - pad, box.y - pad, box.x + box.width + pad, box.y + box.height + pad, opts);
}

function levenshtein(a, b) {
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
  return prev[n];
}

function normalise(text) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

function similarity(got, expected) {
  const g = normalise(got);
  const e = normalise(expected);
  if (!e) return 0;
  return Math.max(0, 1 - levenshtein(g, e) / Math.max(g.length, e.length));
}

function near(a, b, tolerance = 1.6) {
  return Math.abs(a - b) <= tolerance;
}

async function closeOverlay(page) {
  await page.keyboard.press('Escape').catch(() => null);
  await page.waitForTimeout(80);
  await page.keyboard.press('Escape').catch(() => null);
  await page.waitForTimeout(80);
  await page.keyboard.press('Escape').catch(() => null);
  await page.waitForTimeout(120);
}

// ---------------------------------------------------------------------------
// static build checks
// ---------------------------------------------------------------------------

function staticChecks() {
  console.log('\nBuild checks\n');
  const manifest = JSON.parse(fs.readFileSync(path.join(dist, 'manifest.json'), 'utf8'));
  check('manifest.default_locale', manifest.default_locale === 'en', String(manifest.default_locale));
  check('manifest.localized-name', manifest.name === '__MSG_extName__', manifest.name);
  const commands = Object.keys(manifest.commands || {});
  check(
    'manifest.commands',
    ['start-selection', 'capture-window', 'capture-page', 'capture-areas'].every((c) => commands.includes(c)),
    commands.join(', '),
  );
  for (const lang of ['en', 'de', 'hi']) {
    const localeFile = path.join(dist, '_locales', lang, 'messages.json');
    const ok = fs.existsSync(localeFile);
    let complete = false;
    if (ok) {
      const messages = JSON.parse(fs.readFileSync(localeFile, 'utf8'));
      complete = ['extName', 'extDescription', 'actionTitle', 'cmdStartSelection', 'cmdCaptureWindow', 'cmdCapturePage', 'cmdCaptureAreas'].every(
        (key) => messages[key] && typeof messages[key].message === 'string' && messages[key].message.length > 0,
      );
    }
    check(`locales.${lang}`, ok && complete, ok ? 'messages present' : 'missing messages.json');
  }
  for (const code of ['eng', 'deu', 'hin']) {
    const dataFile = path.join(dist, 'tesseract', 'lang-data', `${code}.traineddata`);
    const ok = fs.existsSync(dataFile) && fs.statSync(dataFile).size > 100000;
    check(`bundled-model.${code}`, ok, ok ? `${(fs.statSync(dataFile).size / 1_048_576).toFixed(1)} MB` : 'missing');
  }
}

// ---------------------------------------------------------------------------
// feature checks
// ---------------------------------------------------------------------------

async function testSettingsI18n(context, sw, extId) {
  if (!want('settings-i18n')) return;
  console.log('\nSettings page localisation\n');
  await sw.evaluate(async () => chrome.storage.local.remove('ocrSettings'));
  const settings = await context.newPage();
  settings.on('pageerror', (e) => console.log('[settings pageerror]', e.message));
  await settings.goto(`chrome-extension://${extId}/settings.html`);
  await settings.waitForFunction(() => document.querySelectorAll('#language option').length > 5);

  const initial = await settings.evaluate(() => ({
    lang: document.documentElement.lang,
    title: document.getElementById('interface-title').textContent,
    capture: document.getElementById('capture-title').textContent,
    ocrLangs: [...document.querySelectorAll('#language option')].slice(0, 3).map((o) => [o.value, o.textContent]),
    uiOptions: [...document.querySelectorAll('#uiLanguage option')].map((o) => [o.value, o.textContent]),
    snapMode: document.getElementById('snapMode').value,
    hasRemember: Boolean(document.getElementById('rememberSelection')),
    hasLoupe: Boolean(document.getElementById('showMagnifier')),
  }));
  check('settings.default-english', initial.lang === 'en' && initial.title === 'Interface language', JSON.stringify({ lang: initial.lang, title: initial.title }));
  check(
    'settings.built-in-order',
    JSON.stringify(initial.ocrLangs.map((x) => x[0])) === JSON.stringify(['eng', 'deu', 'hin']) &&
      initial.ocrLangs[2][1] === 'Hindi',
    JSON.stringify(initial.ocrLangs),
  );
  check(
    'settings.ui-language-options',
    JSON.stringify(initial.uiOptions.map((x) => x[0])) === JSON.stringify(['auto', 'en', 'de', 'hi']),
    JSON.stringify(initial.uiOptions),
  );
  check('settings.new-capture-controls', initial.snapMode === 'lines' && initial.hasRemember && initial.hasLoupe, JSON.stringify(initial));

  await settings.selectOption('#language', 'deu');
  let langState = await settings.evaluate(() => ({
    disabled: document.getElementById('downloadLanguageBtn').disabled,
    btn: document.getElementById('downloadLanguageBtn').textContent,
    status: document.getElementById('languageStatusText').textContent,
  }));
  check('settings.german-built-in', langState.disabled && /German is built in/.test(langState.status), JSON.stringify(langState));
  await settings.selectOption('#language', 'hin');
  langState = await settings.evaluate(() => ({
    disabled: document.getElementById('downloadLanguageBtn').disabled,
    status: document.getElementById('languageStatusText').textContent,
  }));
  check('settings.hindi-built-in', langState.disabled && /Hindi is built in/.test(langState.status), JSON.stringify(langState));

  // Switch interface to German.
  await settings.selectOption('#uiLanguage', 'de');
  await settings.waitForTimeout(150);
  let de = await settings.evaluate(() => ({
    lang: document.documentElement.lang,
    docTitle: document.title,
    interfaceTitle: document.getElementById('interface-title').textContent,
    captureTitle: document.getElementById('capture-title').textContent,
    ocrLabels: [...document.querySelectorAll('#language option')].slice(0, 3).map((o) => o.textContent),
    downloadBtn: document.getElementById('downloadLanguageBtn').textContent,
    downloadDisabled: document.getElementById('downloadLanguageBtn').disabled,
    languageStatus: document.getElementById('languageStatusText').textContent,
    snapLabel: document.querySelector('label[for="snapMode"]').textContent,
    rememberLabel: document.querySelector('label[for="rememberSelection"] b').textContent,
  }));
  check(
    'settings.german-ui',
    de.lang === 'de' &&
      de.interfaceTitle === 'Sprache der Oberfläche' &&
      de.captureTitle === 'Aufnahme' &&
      de.ocrLabels[0] === 'Englisch' &&
      de.ocrLabels[1] === 'Deutsch' &&
      de.downloadBtn === 'Integriert' &&
      de.downloadDisabled === true &&
      /Hindi ist integriert/.test(de.languageStatus),
    JSON.stringify(de),
  );
  check('settings.german-dynamic-labels', de.snapLabel === 'Am Text ausrichten' && de.rememberLabel === 'Letzte Auswahl pro Seite merken', JSON.stringify({ snapLabel: de.snapLabel, rememberLabel: de.rememberLabel }));

  // Switch interface to Hindi.
  await settings.selectOption('#uiLanguage', 'hi');
  await settings.waitForTimeout(150);
  const hi = await settings.evaluate(() => ({
    lang: document.documentElement.lang,
    interfaceTitle: document.getElementById('interface-title').textContent,
    captureTitle: document.getElementById('capture-title').textContent,
    ocrLabels: [...document.querySelectorAll('#language option')].slice(0, 3).map((o) => o.textContent),
    rememberLabel: document.querySelector('label[for="rememberSelection"] b').textContent,
    downloadBtn: document.getElementById('downloadLanguageBtn').textContent,
  }));
  check(
    'settings.hindi-ui',
    hi.lang === 'hi' &&
      hi.interfaceTitle === 'इंटरफ़ेस भाषा' &&
      hi.captureTitle === 'कैप्चर' &&
      hi.rememberLabel === 'हर पेज पर पिछला चयन याद रखें' &&
      hi.downloadBtn === 'पहले से शामिल' &&
      hi.ocrLabels[2] === 'हिन्दी',
    JSON.stringify(hi),
  );

  const stored = await sw.evaluate(async () => (await chrome.storage.local.get('ocrSettings')).ocrSettings);
  check('settings.saved-ui-language', stored && stored.uiLanguage === 'hi' && stored.language === 'hin', JSON.stringify({ uiLanguage: stored?.uiLanguage, language: stored?.language }));

  await settings.reload();
  await settings.waitForFunction(() => document.querySelectorAll('#language option').length > 5);
  const afterReload = await settings.evaluate(() => ({
    lang: document.documentElement.lang,
    interfaceTitle: document.getElementById('interface-title').textContent,
    uiValue: document.getElementById('uiLanguage').value,
    languageValue: document.getElementById('language').value,
  }));
  check(
    'settings.persist-after-reload',
    afterReload.lang === 'hi' && afterReload.interfaceTitle === 'इंटरफ़ेस भाषा' && afterReload.uiValue === 'hi' && afterReload.languageValue === 'hin',
    JSON.stringify(afterReload),
  );

  // Back to English + English OCR for the following tests, saved by the page.
  await settings.selectOption('#uiLanguage', 'en');
  await settings.selectOption('#language', 'eng');
  await settings.waitForTimeout(200);
  const back = await settings.evaluate(() => ({
    lang: document.documentElement.lang,
    interfaceTitle: document.getElementById('interface-title').textContent,
  }));
  check('settings.back-to-english', back.lang === 'en' && back.interfaceTitle === 'Interface language', JSON.stringify(back));
  await settings.close();
}

async function testOverlayLanguage(sw, page) {
  if (!want('overlay-language')) return;
  console.log('\nOverlay localisation (German + localized OCR language check)\n');
  await setPrefs(sw, { uiLanguage: 'de', autoRead: true, snapMode: 'off', rememberSelection: false });
  await go(page, '/de');
  await armOverlay(sw);
  await waitFor(
    page,
    () => {
      const root = document.getElementById('quickocr-host')?.shadowRoot;
      return Boolean(root && root.querySelector('.bar')?.textContent.includes('Text lesen'));
    },
    undefined,
    8000,
  );
  let st = await overlayState(page);
  check(
    'overlay.german-chrome',
    st.barButtons.includes('Text lesen') &&
      st.barButtons.includes('Mehrere Bereiche') &&
      st.barButtons.includes('Fang: Aus') &&
      st.barButtons.includes('Neu') &&
      st.hintText.includes('Über Text ziehen') &&
      st.hintText.includes('schließen') &&
      st.toastText.includes('Ziehen Sie über den Text'),
    JSON.stringify({ buttons: st.barButtons, hint: st.hintText, toast: st.toastText }),
  );

  const box = await page.locator('p').boundingBox();
  await dragAround(page, box, 12);
  const text = await waitForResult(page);
  st = await overlayState(page);
  check(
    'overlay.german-result-card',
    st.resultTitle === 'Erkannter Text' &&
      st.resultConfidence.includes('sicher') &&
      st.resultPills.some((p) => p.includes('Wörter') || p.includes('Wort')) &&
      st.resultButtons.some((b) => b.text.startsWith('Kopieren & schließen')) &&
      st.resultButtons.some((b) => b.text === 'Kopieren') &&
      st.resultButtons.some((b) => b.text === 'Neuer Bereich') &&
      st.resultPrimaryHtml.includes('Strg+Enter'),
    JSON.stringify({ title: st.resultTitle, pills: st.resultPills, buttons: st.resultButtons, primary: st.resultPrimaryHtml }),
  );
  check('overlay.german-ocr-text', similarity(text, 'Deutsche Oberfläche funktioniert') > 0.75, `got="${text.replace(/\s+/g, ' ').slice(0, 80)}"`);

  // Fresh overlay, then M: the UI switches to German multi-area wording.
  await closeOverlay(page);
  await armOverlay(sw);
  await waitFor(
    page,
    () => Boolean(document.getElementById('quickocr-host')?.shadowRoot?.querySelector('.hint.visible')?.textContent.includes('Über Text ziehen')),
    undefined,
    8000,
  );
  await page.keyboard.press('m');
  await page.waitForTimeout(150);
  st = await overlayState(page);
  check(
    'overlay.german-multi-toggle',
    st.barButtons.includes('Ein Bereich') &&
      st.toastText.includes('Mehrbereichsmodus') &&
      st.hintText.includes('Bereiche') &&
      st.hintText.includes('schließen'),
    JSON.stringify({ buttons: st.barButtons, toast: st.toastText, hint: st.hintText }),
  );
  await closeOverlay(page);
  await setPrefs(sw);
}

async function testSnap(sw, page) {
  if (!want('snap')) return;
  console.log('\nSnap to text lines / blocks\n');
  await setPrefs(sw, { autoRead: false, snapMode: 'lines', rememberSelection: false, showMagnifier: false });
  await go(page, '/snap');

  const geometry = await page.evaluate(() => {
    const union = (id) => {
      const el = document.getElementById(id);
      const range = document.createRange();
      range.selectNodeContents(el);
      const rects = [...range.getClientRects()];
      return {
        left: Math.min(...rects.map((r) => r.left)),
        top: Math.min(...rects.map((r) => r.top)),
        right: Math.max(...rects.map((r) => r.right)),
        bottom: Math.max(...rects.map((r) => r.bottom)),
        lines: rects.length,
      };
    };
    return { line: union('snap-line'), block: union('snap-block') };
  });

  // --- lines mode: drag slightly outside the line, watch it snap while dragging.
  await armOverlay(sw);
  await waitForBox(page, 8000).catch(() => undefined);
  await page.waitForTimeout(300); // allow settings to arrive
  await drag(page, geometry.line.left - 5, geometry.line.top - 4, geometry.line.right + 5, geometry.line.bottom + 4, { hold: true });
  let mid = await overlayState(page);
  const midBox = mid.box;
  check(
    'snap.live-guides',
    mid.snapV && mid.snapH && near(mid.snapVLeft, geometry.line.right) && near(mid.snapHTop, geometry.line.bottom),
    JSON.stringify({ snapV: mid.snapV, vLeft: mid.snapVLeft, snapH: mid.snapH, hTop: mid.snapHTop, expectRight: geometry.line.right, expectBottom: geometry.line.bottom }),
  );
  await releaseDrag(page);
  let st = await overlayState(page);
  check(
    'snap.lines-exact',
    near(st.box.left, geometry.line.left) &&
      near(st.box.top, geometry.line.top) &&
      near(st.box.width, geometry.line.right - geometry.line.left) &&
      near(st.box.height, geometry.line.bottom - geometry.line.top),
    JSON.stringify({ got: st.box, expect: { left: geometry.line.left, top: geometry.line.top, width: geometry.line.right - geometry.line.left, height: geometry.line.bottom - geometry.line.top } }),
  );
  check('snap.size-label', st.boxVisible && (await page.evaluate(() => document.getElementById('quickocr-host').shadowRoot.querySelector('.size')?.textContent)).startsWith(String(Math.round(geometry.line.right - geometry.line.left))), st.boxVisible ? 'visible' : 'hidden');

  // --- Alt bypass: raw coordinates, no snapping.
  await armOverlay(sw);
  await page.waitForTimeout(250);
  await drag(page, geometry.line.left - 5, geometry.line.top - 4, geometry.line.right + 5, geometry.line.bottom + 4, { alt: true });
  st = await overlayState(page);
  check(
    'snap.alt-bypass',
    near(st.box.left, geometry.line.left - 5, 0.6) &&
      near(st.box.top, geometry.line.top - 4, 0.6) &&
      near(st.box.width, geometry.line.right - geometry.line.left + 10, 0.8) &&
      near(st.box.height, geometry.line.bottom - geometry.line.top + 8, 0.8),
    JSON.stringify({ got: st.box, expect: { left: geometry.line.left - 5, top: geometry.line.top - 4 } }),
  );

  // --- blocks mode: the whole 3-line paragraph snaps to one block.
  await setPrefs(sw, { autoRead: false, snapMode: 'blocks', rememberSelection: false, showMagnifier: false });
  await armOverlay(sw);
  await page.waitForTimeout(300);
  await drag(page, geometry.block.left - 4, geometry.block.top - 4, geometry.block.right + 4, geometry.block.bottom + 4);
  st = await overlayState(page);
  check(
    'snap.blocks-exact',
    near(st.box.left, geometry.block.left) &&
      near(st.box.top, geometry.block.top) &&
      near(st.box.width, geometry.block.right - geometry.block.left) &&
      near(st.box.height, geometry.block.bottom - geometry.block.top),
    JSON.stringify({ got: st.box, expect: { left: geometry.block.left, top: geometry.block.top, width: geometry.block.right - geometry.block.left, height: geometry.block.bottom - geometry.block.top }, lines: geometry.block.lines }),
  );

  // --- cycling with S: blocks -> off -> lines, persisted only for the session.
  await armOverlay(sw);
  await page.waitForTimeout(250);
  await page.keyboard.press('s');
  await page.waitForTimeout(80);
  let btnText = (await overlayState(page)).barButtons;
  await page.keyboard.press('s');
  await page.waitForTimeout(80);
  let btnText2 = (await overlayState(page)).barButtons;
  await page.keyboard.press('s');
  await page.waitForTimeout(80);
  let btnText3 = (await overlayState(page)).barButtons;
  check('snap.cycle-key', btnText.some((b) => b === 'Snap: Off') && btnText2.some((b) => b === 'Snap: Lines') && btnText3.some((b) => b === 'Snap: Blocks'), JSON.stringify({ btnText, btnText2, btnText3 }));
  await closeOverlay(page);
  await setPrefs(sw);
}

async function testLoupe(sw, page) {
  if (!want('loupe')) return;
  console.log('\nMagnifier loupe\n');
  await setPrefs(sw, { autoRead: false, snapMode: 'off', rememberSelection: false, showMagnifier: true });
  await go(page, '/loupe');
  await armOverlay(sw);
  await page.waitForSelector('#quickocr-host', { state: 'attached' });
  // Wait until the prefetch has finished (host opacity restored).
  await waitFor(page, () => {
    const host = document.getElementById('quickocr-host');
    return Boolean(host && host.style.opacity !== '0');
  }, undefined, 10000);

  await page.mouse.move(900, 650);
  await page.mouse.down();
  await page.mouse.move(920, 660, { steps: 4 });
  await page.waitForTimeout(80);
  const st = await overlayState(page);
  const loupe = await page.evaluate(() => {
    const root = document.getElementById('quickocr-host').shadowRoot;
    const loupe = root.querySelector('.loupe');
    const canvas = root.querySelector('.loupe canvas');
    const rect = loupe.getBoundingClientRect();
    const ctx = canvas.getContext('2d');
    const px = ctx.getImageData(6, 6, 1, 1).data;
    const meta = root.querySelector('.loupe-meta').textContent;
    return {
      width: canvas.width,
      height: canvas.height,
      pixel: [px[0], px[1], px[2]],
      meta,
      loupeRect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    };
  });
  check('loupe.visible-on-drag', st.loupeVisible && loupe.width > 100 && loupe.height > 100, JSON.stringify({ visible: st.loupeVisible, w: loupe.width, h: loupe.height }));
  check('loupe.meta-coordinates', /^920, 660 · \d+ × \d+$/.test(loupe.meta), loupe.meta);
  check('loupe.shows-clean-page-pixels', loupe.pixel.every((v) => v >= 235), `pixel=${JSON.stringify(loupe.pixel)} (dimmed overlay would be ~170)`);
  check(
    'loupe.near-cursor',
    loupe.loupeRect.left > 900 && loupe.loupeRect.left < 990 && loupe.loupeRect.top > 640 && loupe.loupeRect.top < 720,
    JSON.stringify(loupe.loupeRect),
  );
  await page.mouse.up();
  await page.waitForTimeout(100);
  const after = await overlayState(page);
  check('loupe.hidden-on-release', !after.loupeVisible, `visible=${after.loupeVisible}`);
  check('loupe.drag-box-sized', after.box.width >= 18 && after.box.height >= 8, JSON.stringify(after.box));
  await closeOverlay(page);

  // Hovering a corner handle shows the loupe for precise resizing.
  await page.keyboard.press('Control+ArrowRight'); // creates no box; overlay may be closed -> reopen
  await armOverlay(sw);
  await page.waitForTimeout(300);
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(100);
  const box = (await overlayState(page)).box;
  await page.mouse.move(box.left + box.width, box.top + box.height);
  await page.waitForTimeout(100);
  const hover = await overlayState(page);
  check('loupe.on-handle-hover', hover.loupeVisible && /^(\d+), (\d+)/.test(hover.loupeMeta), JSON.stringify({ visible: hover.loupeVisible, meta: hover.loupeMeta }));
  await closeOverlay(page);
  await setPrefs(sw);
}

async function testRemember(sw, page) {
  if (!want('remember')) return;
  console.log('\nRemember last selection\n');
  await setPrefs(sw, { autoRead: false, snapMode: 'off', rememberSelection: true, showMagnifier: false });
  await go(page, '/remember');
  await armOverlay(sw);
  await page.waitForSelector('#quickocr-host', { state: 'attached' });
  await page.waitForTimeout(250);
  const chosen = { x: 180, y: 180, width: 540, height: 80 };
  await drag(page, chosen.x, chosen.y, chosen.x + chosen.width, chosen.y + chosen.height);
  let st = await overlayState(page);
  check('remember.box-drawn', st.boxVisible && near(st.box.left, chosen.x) && near(st.box.top, chosen.y) && near(st.box.width, chosen.width) && near(st.box.height, chosen.height), JSON.stringify(st.box));
  await page.waitForTimeout(200);
  const stored = await sw.evaluate(async () => (await chrome.storage.local.get('lastSelections')).lastSelections || {});
  const entry = stored[`${ORIGIN}/remember`];
  check('remember.persisted-per-page', Boolean(entry) && near(entry.x, chosen.x) && near(entry.width, chosen.width), JSON.stringify(entry));

  // Reload the page: reopening the overlay restores the exact box.
  await go(page, '/remember');
  await armOverlay(sw);
  await waitForBox(page, 8000);
  st = await overlayState(page);
  check(
    'remember.restored-after-reload',
    st.boxVisible &&
      near(st.box.left, chosen.x) &&
      near(st.box.top, chosen.y) &&
      near(st.box.width, chosen.width) &&
      near(st.box.height, chosen.height) &&
      st.toastText.includes('Last area restored'),
    JSON.stringify({ box: st.box, toast: st.toastText }),
  );

  // Esc dismisses the suggested box and closes the overlay in one press.
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  check('remember.esc-dismisses-suggestion', !(await overlayState(page)).host, 'overlay closed');

  // Reopen and repeat with Enter only.
  await armOverlay(sw);
  await waitForBox(page, 8000);
  await page.keyboard.press('Enter');
  const text = await waitForResult(page);
  check('remember.repeat-read-with-enter', similarity(text, 'Remembered selection works') > 0.8 && /remembered selection works/i.test(text), `got="${text.replace(/\s+/g, ' ').slice(0, 90)}"`);
  await closeOverlay(page);
  await setPrefs(sw);
}

async function testKeyboard(sw, page) {
  if (!want('keyboard')) return;
  console.log('\nKeyboard-only quick read + resizing\n');
  await setPrefs(sw, { autoRead: false, snapMode: 'off', rememberSelection: false, showMagnifier: false });
  await go(page, '/keyboard-keys');
  await armOverlay(sw);
  await page.waitForSelector('#quickocr-host', { state: 'attached' });
  await page.waitForTimeout(250);
  let st = await overlayState(page);
  check('keyboard.idle-hint', st.hintVisible && st.hintText.includes('Drag over text'), st.hintText);

  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(80);
  st = await overlayState(page);
  const boxOf = (state) => state.box;
  check(
    'keyboard.arrow-creates-centred-box',
    st.boxVisible && near(st.box.left, 360) && near(st.box.top, 330) && near(st.box.width, 560) && near(st.box.height, 240),
    JSON.stringify(st.box),
  );
  check('keyboard.hint-shows-shortcuts', st.hintVisible && st.hintText.includes('Arrows move') && st.hintText.includes('resize') && st.hintText.includes('Enter'), st.hintText);

  await page.keyboard.press('Control+ArrowRight');
  await page.keyboard.press('Control+Alt+ArrowRight');
  await page.keyboard.press('Control+ArrowUp');
  await page.keyboard.press('Control+Shift+ArrowDown');
  await page.keyboard.press('Control+ArrowLeft');
  await page.waitForTimeout(60);
  st = await overlayState(page);
  // 560 +5 +1 -5 = 561 wide; 240 -5 +20 = 255 high; top-left unchanged by resize.
  check(
    'keyboard.ctrl-arrows-resize',
    near(st.box.width, 561) && near(st.box.height, 255) && near(st.box.left, 360) && near(st.box.top, 330),
    JSON.stringify(st.box),
  );
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Alt+ArrowDown');
  await page.waitForTimeout(60);
  st = await overlayState(page);
  check('keyboard.arrows-move', near(st.box.left, 380) && near(st.box.top, 331) && near(st.box.width, 561), JSON.stringify(st.box));

  // Smallest box guard: shrinking never goes below the minimum.
  for (let i = 0; i < 80; i += 1) await page.keyboard.press('Control+Shift+ArrowLeft');
  st = await overlayState(page);
  check('keyboard.resize-minimum', st.box.width === 8, `width=${st.box.width}`);
  await closeOverlay(page);

  // Keyboard-only read of the centred box.
  await go(page, '/keyboard-read');
  await armOverlay(sw);
  await page.waitForSelector('#quickocr-host', { state: 'attached' });
  await page.waitForTimeout(250);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  const text = await waitForResult(page);
  check('keyboard.quick-read', similarity(text, 'Keyboard quick read works') > 0.8, `got="${text.replace(/\s+/g, ' ').slice(0, 80)}"`);
  await closeOverlay(page);
  await setPrefs(sw);
}

async function testMulti(sw, page) {
  if (!want('multi')) return;
  console.log('\nMulti-area capture\n');
  await setPrefs(sw, { autoRead: false, snapMode: 'off', rememberSelection: false, showMagnifier: false, language: 'eng' });
  await go(page, '/multi');
  await armOverlay(sw, { multi: true });
  await page.waitForSelector('#quickocr-host', { state: 'attached' });
  await page.waitForTimeout(300);
  let st = await overlayState(page);
  check('multi.opens-in-multi-mode', st.hintVisible && st.hintText.includes('Drag to add areas') && st.barButtons.includes('Single area'), JSON.stringify({ hint: st.hintText, buttons: st.barButtons }));

  const boxes = {};
  for (const id of ['m1', 'm2', 'm3']) boxes[id] = await page.locator(`#${id}`).boundingBox();
  await dragAround(page, boxes.m1, 10);
  await page.waitForTimeout(60);
  st = await overlayState(page);
  check('multi.first-area-added', st.areas.length === 1 && st.areas[0].badge === '1' && st.barVisible && st.barButtons.some((b) => b === 'Read areas (1)'), JSON.stringify({ areas: st.areas, buttons: st.barButtons }));
  await dragAround(page, boxes.m2, 10);
  await page.waitForTimeout(60);
  await dragAround(page, boxes.m3, 10);
  await page.waitForTimeout(60);
  st = await overlayState(page);
  check('multi.three-areas', st.areas.length === 3 && st.areas.map((a) => a.badge).join(',') === '1,2,3' && st.barButtons.some((b) => b === 'Read areas (3)'), JSON.stringify({ badges: st.areas.map((a) => a.badge), buttons: st.barButtons }));
  check(
    'multi.area-geometry-badge',
    near(st.areas[0].left, boxes.m1.x - 10, 1) && near(st.areas[0].top, boxes.m1.y - 10, 1) && near(st.areas[1].left, boxes.m2.x - 10, 1),
    JSON.stringify(st.areas),
  );

  // Remove the middle area via its × button.
  const removePoint = await page.evaluate(() => {
    const root = document.getElementById('quickocr-host').shadowRoot;
    const btn = root.querySelector('.marea-remove[data-remove-area="1"]');
    const r = btn.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await page.mouse.click(removePoint.x, removePoint.y);
  await page.waitForTimeout(120);
  st = await overlayState(page);
  check('multi.remove-area', st.areas.length === 2 && st.areas.map((a) => a.badge).join(',') === '1,2' && st.barButtons.some((b) => b === 'Read areas (2)'), JSON.stringify({ badges: st.areas.map((a) => a.badge), buttons: st.barButtons }));

  // Read both remaining areas: progress + combined result.
  await page.keyboard.press('Enter');
  const progressSeen = [];
  let resultText = '';
  const started = Date.now();
  while (Date.now() - started < 180000) {
    const done = await page.evaluate(() => Boolean(document.getElementById('quickocr-host')?.shadowRoot?.querySelector('[data-quickocr="result"]')));
    if (done) break;
    const p = await page.evaluate(() => {
      const root = document.getElementById('quickocr-host')?.shadowRoot;
      const el = root?.querySelector('.progress');
      return el && el.classList.contains('visible') ? el.querySelector('.progress-label')?.textContent || '' : '';
    });
    if (p) progressSeen.push(p);
    await page.waitForTimeout(120);
  }
  resultText = (await page.locator('[data-quickocr="result"] .text').innerText()).trim();
  st = await overlayState(page);
  const norm = normalise(resultText);
  check('multi.combined-text', norm.includes('alpha') && norm.includes('gamma') && !norm.includes('beta'), `got="${resultText.replace(/\s+/g, ' ').slice(0, 120)}"`);
  check(
    'multi.result-meta',
    st.resultPills.some((p) => p === '2 areas') && st.resultButtons.some((b) => b.text === 'Image' && !b.disabled),
    JSON.stringify({ pills: st.resultPills, buttons: st.resultButtons }),
  );
  check(
    'multi.progress-per-area',
    progressSeen.some((p) => p.includes('Area 1 of 2')) && progressSeen.some((p) => p.includes('Area 2 of 2')),
    JSON.stringify([...new Set(progressSeen)].slice(0, 4)),
  );

  // Closing the result returns to the multi-area selection, then Esc clears it.
  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);
  st = await overlayState(page);
  check('multi.result-close-keeps-areas', !st.resultVisible && st.areas.length === 2 && st.barVisible, JSON.stringify({ result: st.resultVisible, areas: st.areas.length, bar: st.barVisible }));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);
  st = await overlayState(page);
  check('multi.esc-clears-areas', st.host && st.areas.length === 0 && st.hintVisible && st.hintText.includes('Drag to add areas'), JSON.stringify({ host: st.host, areas: st.areas.length, hint: st.hintText }));

  // Keyboard-only multi-area: arrows create a draft, Enter adds it as an area.
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(100);
  st = await overlayState(page);
  check(
    'multi.keyboard-draft',
    st.boxVisible && st.barButtons.includes('Add area') && st.hintVisible && st.hintText.includes('add area'),
    JSON.stringify({ boxVisible: st.boxVisible, buttons: st.barButtons, hint: st.hintText }),
  );
  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  st = await overlayState(page);
  check(
    'multi.keyboard-enter-adds-area',
    st.areas.length === 1 && !st.boxVisible && st.barButtons.includes('Read areas (1)') && st.barButtons.includes('Clear'),
    JSON.stringify({ areas: st.areas.length, boxVisible: st.boxVisible, buttons: st.barButtons }),
  );
  await closeOverlay(page);
  await setPrefs(sw);
}

async function testWindowCapture(sw, page) {
  if (!want('window')) return;
  console.log('\nFull-window capture with one action\n');
  await setPrefs(sw, { autoRead: false, snapMode: 'off', rememberSelection: false, showMagnifier: false, language: 'eng' });
  await go(page, '/window');
  await armOverlay(sw, { capture: 'window' });
  let text = '';
  try {
    text = await waitForResult(page, 180000);
  } catch (e) {
    const st = await overlayState(page);
    check('window.capture-result', false, `no result: ${JSON.stringify({ toast: st.toastText, progress: st.progressText, host: st.host })}`);
    return;
  }
  const norm = normalise(text);
  check(
    'window.capture-result',
    norm.includes('top left') && norm.includes('top right') && norm.includes('bottom left') && norm.includes('bottom right'),
    `got="${text.replace(/\s+/g, ' ').slice(0, 180)}"`,
  );
  const st = await overlayState(page);
  check(
    'window.result-card-shown',
    st.resultVisible && st.resultTitle === 'Recognised text' && !/display:\s*none/.test(st.hostStyle),
    JSON.stringify({ title: st.resultTitle, hostStyle: st.hostStyle }),
  );
  await closeOverlay(page);
}

async function testPageCapture(sw, page) {
  if (!want('page')) return;
  console.log('\nFull-page capture with one action\n');
  await setPrefs(sw, { autoRead: false, snapMode: 'off', rememberSelection: false, showMagnifier: false, language: 'eng', layoutPreset: 'balanced' });
  await go(page, '/tall');
  await page.evaluate(() => window.scrollTo(0, 250));
  await page.waitForTimeout(150);
  const before = await page.evaluate(() => ({ y: window.scrollY, h: document.documentElement.scrollHeight }));
  await armOverlay(sw, { capture: 'page' });
  let text = '';
  try {
    text = await waitForResult(page, 300000);
  } catch (e) {
    const st = await overlayState(page);
    check('page.capture-result', false, `no result: ${JSON.stringify({ toast: st.toastText, progress: st.progressText, host: st.host })}`);
    return;
  }
  const norm = normalise(text);
  check(
    'page.capture-top-section',
    norm.includes('beginning of the long page'),
    `got="${text.replace(/\s+/g, ' ').slice(0, 240)}"`,
  );
  check('page.capture-middle-section', norm.includes('middle section marker'), `present=${norm.includes('middle section marker')}`);
  check('page.capture-bottom-section', norm.includes('ending of the long page'), `present=${norm.includes('ending of the long page')}`);
  check('page.fixed-header-not-repeated', !norm.includes('fixed site header'), `header mentions=${(norm.match(/fixed site header/g) || []).length}`);
  const after = await page.evaluate(() => {
    const header = document.getElementById('fixed-header');
    const style = getComputedStyle(header);
    return {
      y: window.scrollY,
      inlineVisibility: header.style.getPropertyValue('visibility'),
      computedVisibility: style.visibility,
      inlineScrollBehavior: document.documentElement.style.getPropertyValue('scroll-behavior'),
    };
  });
  check(
    'page.restores-scroll-and-styles',
    near(after.y, before.y, 1) && after.inlineVisibility === '' && after.computedVisibility === 'visible' && after.inlineScrollBehavior === '',
    JSON.stringify({ before, after }),
  );
  await closeOverlay(page);
}

async function testOcrLanguage(sw, page, { code, route, expected, name, minScore = 0.75 }) {
  console.log(`\nBuilt-in OCR model: ${name} (${code})\n`);
  await setPrefs(sw, { language: code, autoRead: true, autoCopy: false, snapMode: 'off', rememberSelection: false, showMagnifier: false, uiLanguage: 'en' });
  await go(page, route);
  await armOverlay(sw);
  await page.waitForSelector('#quickocr-host', { state: 'attached' });
  await page.waitForTimeout(250);
  const ps = page.locator('p');
  const first = await ps.nth(0).boundingBox();
  const last = await ps.nth(1).boundingBox();
  const left = Math.min(first.x, last.x) - 14;
  const top = Math.min(first.y, last.y) - 14;
  const right = Math.max(first.x + first.width, last.x + last.width) + 14;
  const bottom = Math.max(first.y + first.height, last.y + last.height) + 14;
  await drag(page, left, top, right, bottom);
  let text = '';
  try {
    text = await waitForResult(page, 180000);
  } catch {
    const st = await overlayState(page);
    check(`ocr.${code}`, false, `no result: ${JSON.stringify({ toast: st.toastText, progress: st.progressText })}`);
    return;
  }
  const score = similarity(text, expected);
  check(`ocr.${code}-accuracy`, score >= minScore, `score=${score.toFixed(2)} got="${text.replace(/\s+/g, ' ').slice(0, 120)}"`);
  if (code === 'hin') {
    check('ocr.hin-devanagari', /[\u0900-\u097F]/.test(text), `got="${text.replace(/\s+/g, ' ').slice(0, 80)}"`);
  }
  await closeOverlay(page);
}

async function main() {
  staticChecks();
  const testDist = prepareTestDist(root);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, ORIGIN);
    const html = fixtures[url.pathname] || fixtures['/plain'];
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

  const userDir = path.join(root, '.e2e-profile');
  fs.rmSync(userDir, { recursive: true, force: true });
  const context = await chromium.launchPersistentContext(userDir, {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${testDist}`, `--load-extension=${testDist}`, '--no-first-run'],
    viewport: { width: 1280, height: 900 },
  });

  try {
    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceWorker', { timeout: 15000 });
    const extId = new URL(sw.url()).host;
    // Close the on-install settings tab so the fixture page is the active tab.
    await sw.evaluate(async () => {
      const tabs = await chrome.tabs.query({});
      for (const tab of tabs) if (tab.url && tab.url.includes('settings.html')) await chrome.tabs.remove(tab.id);
      // This suite tests capture/selection, not onboarding: mark the walkthrough as seen.
      await chrome.storage.local.set({ walkthroughSeen: true });
    });
    const page = await context.newPage();
    if (DEBUG) {
      page.on('console', (m) => console.log('[page]', m.type(), m.text()));
      page.on('pageerror', (e) => console.log('[pageerror]', e.message));
    }
    await page.goto(`${ORIGIN}/plain`);
    await page.bringToFront();

    const steps = [
      ['settings-i18n', () => testSettingsI18n(context, sw, extId)],
      ['overlay-language', () => testOverlayLanguage(sw, page)],
      ['snap', () => testSnap(sw, page)],
      ['loupe', () => testLoupe(sw, page)],
      ['remember', () => testRemember(sw, page)],
      ['keyboard', () => testKeyboard(sw, page)],
      ['multi', () => testMulti(sw, page)],
      ['window', () => testWindowCapture(sw, page)],
      ['page', () => testPageCapture(sw, page)],
    ];
    for (const [name, run] of steps) {
      if (!want(name)) continue;
      try {
        await run();
      } catch (error) {
        check(`${name}.completed`, false, String(error && error.message ? error.message : error).split('\n')[0]);
        await page.keyboard.press('Escape').catch(() => null);
      }
    }

    if (want('ocr-language')) {
      try {
        // runtime.sendMessage does not reach the sender's own context, so ask
        // from an extension page (the settings page) like the real UI does.
        const probe = await context.newPage();
        await probe.goto(`chrome-extension://${extId}/settings.html`);
        const status = await probe.evaluate(
          () =>
            new Promise((resolve) => {
              chrome.runtime.sendMessage({ type: 'LANGUAGE_STATUS', target: 'service-worker' }, (response) =>
                resolve(response || { error: chrome.runtime.lastError?.message }),
              );
            }),
        );
        await probe.close();
        const bundled = status?.result?.bundledLanguages || [];
        check(
          'ocr.bundled-status',
          ['eng', 'deu', 'hin'].every((code) => bundled.includes(code)),
          JSON.stringify(status?.result || status),
        );
        await testOcrLanguage(sw, page, {
          code: 'deu',
          route: '/german',
          expected: 'Guten Morgen Berlin Die Bestellung ist unterwegs',
          name: 'German',
          minScore: 0.8,
        });
        await testOcrLanguage(sw, page, {
          code: 'hin',
          route: '/hindi',
          expected: 'नमस्ते भारत यह हिंदी परीक्षण है',
          name: 'Hindi',
          minScore: 0.55,
        });
      } catch (error) {
        check('ocr-language.completed', false, String(error && error.message ? error.message : error).split('\n')[0]);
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
  console.error('features e2e failed:', error);
  process.exitCode = 1;
});
