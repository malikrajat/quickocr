/**
 * E2E checks for the look & feel, onboarding and trust batch:
 *   - overlay themes (light / dark / follow the page, incl. image backgrounds)
 *   - accent colour options, compact result card, motion + reduced-motion
 *   - first-run walkthrough (3 steps) + "?" keyboard shortcut cheat sheet
 *   - offline indicator, engine warm-up / first-load status, cold-read pill
 *   - settings: import/export JSON, per-site rules, history off by default & clear-all
 *   - "Test my setup" page reading sample images in English, German and Hindi
 *   - per-site rules at runtime: always auto-copy, never show overlay
 *
 *   pnpm build && node tests/e2e/look-feel-e2e.cjs
 */

const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');

const root = path.join(__dirname, '..', '..');
const dist = path.join(root, 'dist');
const PORT = 5071;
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

const pageHtml = (body, bodyStyle = 'background:#ffffff') =>
  `<!doctype html><meta charset="utf-8"><title>QuickOCR look fixture</title><body style="margin:0;width:1280px;height:900px;position:relative;overflow:hidden;${bodyStyle}">${body}</body>`;

const fixtures = {
  '/light': pageHtml(`
    <p id="txt" style="position:absolute;left:200px;top:200px;margin:0;font:700 28px Arial,sans-serif;color:#111;white-space:nowrap">Light page fixture</p>
  `),
  '/dark': pageHtml(
    `<p id="txt" style="position:absolute;left:200px;top:200px;margin:0;font:700 28px Arial,sans-serif;color:#f1f5f9;white-space:nowrap">Dark page fixture</p>`,
    'background:#10141c',
  ),
  '/image-dark': pageHtml(
    `<p id="txt" style="position:absolute;left:200px;top:200px;margin:0;font:700 28px Arial,sans-serif;color:#f8fafc;white-space:nowrap">Dark gradient fixture</p>`,
    'background:linear-gradient(135deg,#0b1020,#1e293b)',
  ),
  '/plain': pageHtml(`
    <p id="txt" style="position:absolute;left:200px;top:200px;margin:0;font:700 28px Arial,sans-serif;color:#111;white-space:nowrap">Cold read fixture text</p>
  `),
  '/long': pageHtml(`
    <p id="txt" style="position:absolute;left:200px;top:200px;margin:0;font:700 28px Arial,sans-serif;color:#111;white-space:nowrap">Always copy this text</p>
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
  historyEnabled: false,
  overlayTheme: 'page',
  accentColor: 'indigo',
  compactCard: 'auto',
  siteRules: [],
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
  await page.waitForTimeout(100);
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
    confidence: opts.confidence ?? 90,
    wordConfidences: opts.wordConfidences,
    previewDataUrl: opts.previewDataUrl,
    engineLoadMs: opts.engineLoadMs,
    engineFirstLoadMs: opts.engineFirstLoadMs,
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
      meanConfidence: opts.confidence ?? 90,
      highConfidenceRatio: 0.9,
      passes: 1,
      bestVariant: 'auto',
      psm: '4',
      needsReview: false,
      durationMs: 900,
    },
  };
}

async function injectResult(sw, page, result) {
  await armOverlay(sw);
  await waitHost(page);
  await page.waitForTimeout(500);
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
  await page.waitForTimeout(240);
}

async function overlayInfo(page) {
  return page.evaluate(() => {
    const host = document.getElementById('quickocr-host');
    const root = host?.shadowRoot;
    if (!root) return { host: false };
    const q = (s) => root.querySelector(s);
    const walkthrough = q('.walkthrough-layer');
    const cheatsheet = q('.cheatsheet-layer');
    const offline = q('.offline-chip');
    const historyChip = q('.history-chip');
    const card = q('[data-quickocr="result"]');
    return {
      host: true,
      theme: host.dataset.qoTheme || '',
      accent: host.style.getPropertyValue('--qo-accent').trim(),
      offlineChipText: offline?.textContent || '',
      offlineChipVisible: offline ? getComputedStyle(offline).display !== 'none' && offline.getBoundingClientRect().width > 20 : false,
      walkthroughOpen: Boolean(walkthrough && !walkthrough.hidden),
      walkthroughSteps: [...(root.querySelectorAll('.walkthrough-step') ?? [])].map((s) => s.textContent || ''),
      walkthroughStart: root.querySelector('[data-action="walkthrough-start"]')?.textContent || '',
      cheatsheetOpen: Boolean(cheatsheet && !cheatsheet.hidden),
      cheatsheetRows: [...(root.querySelectorAll('.cheat-row') ?? [])].map((r) => r.textContent || ''),
      historyChipVisible: Boolean(historyChip && !historyChip.hidden && getComputedStyle(historyChip).display !== 'none'),
      historyChipText: historyChip?.textContent || '',
      stageClass: q('.stage')?.className || '',
      boxVisible: Boolean(q('.box')?.classList.contains('visible')),
      toast: q('.toast')?.classList.contains('visible') ? q('.toast').textContent : '',
      card: card
        ? {
            classes: card.className,
            width: card.getBoundingClientRect().width,
            background: getComputedStyle(card).backgroundColor,
            animationName: getComputedStyle(card).animationName,
            primaryBg: q('.btn-primary') ? getComputedStyle(q('.btn-primary')).backgroundColor : '',
            offlinePill: q('.offline-pill')?.textContent || '',
            pills: [...card.querySelectorAll('.meta .pill')].map((p) => p.textContent),
            footButtons: [...card.querySelectorAll('.result-foot button')].map((b) => b.textContent.trim()),
            copyState: q('.copy-state')?.classList.contains('visible') ? q('.copy-state').textContent : '',
            text: q('.text')?.textContent || '',
          }
        : null,
      boxStyle: q('.box')
        ? {
            transitionProperty: getComputedStyle(q('.box')).transitionProperty,
            transitionDuration: getComputedStyle(q('.box')).transitionDuration,
            animationName: getComputedStyle(q('.box')).animationName,
            borderColor: getComputedStyle(q('.box')).borderTopColor,
          }
        : null,
    };
  });
}

async function readClipboard(page) {
  const text = await page.evaluate(() => navigator.clipboard.readText());
  return text.replace(/\r\n?/g, '\n');
}

async function acceptNextDialog(page) {
  page.once('dialog', (dialog) => dialog.accept());
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

async function testWalkthrough(sw, page) {
  console.log('\nFirst-run walkthrough\n');
  await sw.evaluate(async () => {
    await chrome.storage.local.remove(['walkthroughSeen', 'ocrSettings']);
  });
  await setPrefs(sw, { autoRead: false, overlayTheme: 'light' });
  await go(page, '/plain');
  await armOverlay(sw);
  await waitHost(page);
  await page.waitForFunction(
    () => {
      const layer = document.getElementById('quickocr-host')?.shadowRoot?.querySelector('.walkthrough-layer');
      return Boolean(layer && !layer.hidden);
    },
    undefined,
    { timeout: 8000 },
  );
  let info = await overlayInfo(page);
  check(
    'walkthrough.appears-on-first-open',
    info.walkthroughOpen && info.walkthroughSteps.length === 3 && info.walkthroughStart === 'Start selecting',
    JSON.stringify({ steps: info.walkthroughSteps.length, start: info.walkthroughStart }),
  );
  check(
    'walkthrough.three-step-copy',
    /Drag over text/.test(info.walkthroughSteps[0]) &&
      /Release to read & copy/.test(info.walkthroughSteps[1]) &&
      /Paste anywhere/.test(info.walkthroughSteps[2]) &&
      /Edit in the result card/.test(info.walkthroughSteps[2]),
    JSON.stringify(info.walkthroughSteps.map((s) => s.slice(0, 42))),
  );
  check('offline.chip-visible-in-overlay', info.offlineChipVisible && info.offlineChipText === 'Offline · on-device', JSON.stringify({ text: info.offlineChipText, visible: info.offlineChipVisible }));

  // Modal while open: dragging across the walkthrough card must not create a selection.
  const box = await page.locator('#txt').boundingBox();
  await drag(page, 500, 380, 780, 520);
  info = await overlayInfo(page);
  check('walkthrough.blocks-selection-until-dismissed', info.walkthroughOpen && !info.boxVisible, JSON.stringify({ open: info.walkthroughOpen, box: info.boxVisible }));

  // Enter dismisses it, remembers the choice and leaves the overlay usable.
  await page.keyboard.press('Enter');
  await page.waitForTimeout(150);
  info = await overlayInfo(page);
  const seen = await getStorage(sw, 'walkthroughSeen');
  check('walkthrough.dismissed-with-enter', !info.walkthroughOpen && seen === true && /Drag over the text/.test(info.toast), JSON.stringify({ open: info.walkthroughOpen, seen, toast: info.toast }));

  await dragAround(page, box, 14);
  await page.waitForTimeout(150);
  info = await overlayInfo(page);
  check('walkthrough.overlay-usable-after-dismiss', info.boxVisible, `boxVisible=${info.boxVisible}`);

  // Reopening does not show it again.
  await closeOverlay(page);
  await armOverlay(sw);
  await waitHost(page);
  await page.waitForTimeout(600);
  info = await overlayInfo(page);
  check('walkthrough.not-shown-again', !info.walkthroughOpen, `open=${info.walkthroughOpen}`);
  await closeOverlay(page);
}

async function clickShadowPoint(page, selector) {
  const point = await page.evaluate((sel) => {
    const root = document.getElementById('quickocr-host')?.shadowRoot;
    const node = root?.querySelector(sel);
    if (!node) return null;
    const r = node.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, selector);
  if (!point) throw new Error(`missing shadow element: ${selector}`);
  await page.mouse.click(point.x, point.y);
  return point;
}

async function testCloseControls(sw, page) {
  console.log('\nClose / cancel at every step\n');
  await sw.evaluate(() => chrome.storage.local.set({ walkthroughSeen: true }));
  await setPrefs(sw, { autoRead: false, autoCopy: false, overlayTheme: 'light' });

  // 1. Idle overlay (dim shadow before drawing): a visible Close button exits at once.
  await go(page, '/plain');
  await armOverlay(sw);
  await waitHost(page);
  await page.waitForTimeout(500);
  const idle = await page.evaluate(() => {
    const root = document.getElementById('quickocr-host')?.shadowRoot;
    const chip = root?.querySelector('.close-chip');
    if (!chip) return null;
    const r = chip.getBoundingClientRect();
    return {
      text: chip.textContent.replace(/\s+/g, ' ').trim(),
      title: chip.getAttribute('title') || '',
      aria: chip.getAttribute('aria-label') || '',
      rect: { top: Math.round(r.top), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) },
      visible:
        getComputedStyle(chip).display !== 'none' &&
        getComputedStyle(chip).visibility !== 'hidden' &&
        r.width > 40 &&
        r.height > 20 &&
        r.top < 90 &&
        r.right > window.innerWidth - 180 &&
        r.right <= window.innerWidth,
    };
  });
  check(
    'close.idle-visible-button',
    Boolean(idle) && idle.visible && /Close/.test(idle.text) && /Close/.test(idle.title) && Boolean(idle.aria),
    JSON.stringify(idle),
  );
  await clickShadowPoint(page, '.close-chip');
  await page.waitForTimeout(200);
  check(
    'close.idle-button-closes-everything',
    (await page.locator('#quickocr-host').count()) === 0,
    'overlay host removed',
  );

  // 2. After dragging a box (ready, before reading): Close is still right there.
  await go(page, '/plain');
  await armOverlay(sw);
  await waitHost(page);
  await page.waitForTimeout(450);
  const box = await page.locator('#txt').boundingBox();
  await dragAround(page, box, 10);
  await page.waitForTimeout(180);
  const info = await overlayInfo(page);
  const readyChip = await page.evaluate(() => {
    const chip = document.getElementById('quickocr-host')?.shadowRoot?.querySelector('.close-chip');
    if (!chip) return false;
    const r = chip.getBoundingClientRect();
    return getComputedStyle(chip).display !== 'none' && r.width > 40 && r.height > 20;
  });
  check('close.visible-after-drag', readyChip && info.boxVisible, JSON.stringify({ chip: readyChip, box: info.boxVisible }));
  await clickShadowPoint(page, '.close-chip');
  await page.waitForTimeout(200);
  check(
    'close.after-drag-button-closes-everything',
    (await page.locator('#quickocr-host').count()) === 0,
    'overlay host removed',
  );

  // 3. Copy & close in the result card removes the card, selection and shadow.
  await go(page, '/plain');
  await injectResult(sw, page, makeResult('Close me completely'));
  await clickShadowPoint(page, '[data-quickocr="result"] .btn-primary');
  await page.waitForTimeout(250);
  const clip = await readClipboard(page);
  const hostAfterCopy = await page.locator('#quickocr-host').count();
  check(
    'close.copy-and-close-removes-everything',
    hostAfterCopy === 0 && clip === 'Close me completely',
    JSON.stringify({ host: hostAfterCopy, clip }),
  );

  // 4. Result card X closes the card and the overlay/shadow too.
  await go(page, '/plain');
  await injectResult(sw, page, makeResult('X closes all'));
  await clickShadowPoint(page, '[data-quickocr="result"] .result-head .icon-btn:last-child');
  await page.waitForTimeout(250);
  check(
    'close.result-x-removes-everything',
    (await page.locator('#quickocr-host').count()) === 0,
    'overlay host removed',
  );

  // 5. Esc from the result card closes everything too.
  await go(page, '/plain');
  await injectResult(sw, page, makeResult('Esc closes all'));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  check(
    'close.esc-result-removes-everything',
    (await page.locator('#quickocr-host').count()) === 0,
    'overlay host removed',
  );

  // 6. The persistent Close button is labelled in the chosen interface language.
  await setPrefs(sw, { autoRead: false, autoCopy: false, overlayTheme: 'light', uiLanguage: 'de' });
  await go(page, '/plain');
  await armOverlay(sw);
  await waitHost(page);
  await page.waitForTimeout(500);
  const deChip = await page.evaluate(() =>
    document.getElementById('quickocr-host')?.shadowRoot?.querySelector('.close-chip')?.textContent?.replace(/\s+/g, ' ').trim() || '',
  );
  check('close.german-label', /Schließen/.test(deChip), deChip);
  await clickShadowPoint(page, '.close-chip');
  await page.waitForTimeout(200);
  await setPrefs(sw, { autoRead: false, autoCopy: false, overlayTheme: 'light', uiLanguage: 'en' });
}

async function testThemesAndAccent(sw, page) {
  console.log('\nOverlay themes + accent colour\n');
  await setPrefs(sw, { overlayTheme: 'light', accentColor: 'indigo' });
  await go(page, '/light');
  await injectResult(sw, page, makeResult('Theme check'));
  let info = await overlayInfo(page);
  check(
    'theme.light',
    info.theme === 'light' && info.card && info.card.background === 'rgb(255, 255, 255)',
    JSON.stringify({ theme: info.theme, bg: info.card?.background }),
  );
  await closeOverlay(page);

  await setPrefs(sw, { overlayTheme: 'dark' });
  await go(page, '/light');
  await injectResult(sw, page, makeResult('Theme check'));
  info = await overlayInfo(page);
  check(
    'theme.dark',
    info.theme === 'dark' && info.card && info.card.background === 'rgb(20, 26, 38)',
    JSON.stringify({ theme: info.theme, bg: info.card?.background }),
  );
  await closeOverlay(page);

  // Follow the page: light page -> light, CSS dark page -> dark.
  await setPrefs(sw, { overlayTheme: 'page' });
  await go(page, '/light');
  await armOverlay(sw);
  await waitHost(page);
  await waitPrefetch(page);
  await page.waitForTimeout(350);
  info = await overlayInfo(page);
  check('theme.follow-light-page', info.theme === 'light', `theme=${info.theme}`);
  await closeOverlay(page);

  await go(page, '/dark');
  await armOverlay(sw);
  await waitHost(page);
  await waitPrefetch(page);
  await page.waitForTimeout(350);
  info = await overlayInfo(page);
  check('theme.follow-dark-page', info.theme === 'dark', `theme=${info.theme}`);
  await closeOverlay(page);

  // Dark background coming from a gradient/image: decided from the screenshot pixels.
  await go(page, '/image-dark');
  await armOverlay(sw);
  await waitHost(page);
  await waitPrefetch(page);
  await page
    .waitForFunction(
      () => document.getElementById('quickocr-host')?.dataset.qoTheme === 'dark',
      undefined,
      { timeout: 5000 },
    )
    .catch(() => undefined);
  info = await overlayInfo(page);
  check('theme.follow-image-background', info.theme === 'dark', `theme=${info.theme}`);
  await closeOverlay(page);

  // Accent colour is applied to the overlay host and card controls.
  await setPrefs(sw, { overlayTheme: 'light', accentColor: 'rose' });
  await go(page, '/light');
  await injectResult(sw, page, makeResult('Accent check'));
  info = await overlayInfo(page);
  check(
    'accent.rose-applied',
    info.accent === '#e11d48' && info.card?.primaryBg === 'rgb(225, 29, 72)' && info.boxStyle?.borderColor === 'rgb(225, 29, 72)',
    JSON.stringify({ var: info.accent, primary: info.card?.primaryBg, boxBorder: info.boxStyle?.borderColor }),
  );
  await closeOverlay(page);
  await setPrefs(sw, { overlayTheme: 'light', accentColor: 'blue' });
  await go(page, '/light');
  await armOverlay(sw);
  await waitHost(page);
  await page.waitForTimeout(450);
  const box = await page.locator('#txt').boundingBox();
  await dragAround(page, box, 10);
  await page.waitForTimeout(120);
  info = await overlayInfo(page);
  check('accent.blue-selection-box', info.accent === '#2563eb' && info.boxStyle?.borderColor === 'rgb(37, 99, 235)', JSON.stringify({ var: info.accent, border: info.boxStyle?.borderColor }));
  await closeOverlay(page);
}

async function testCompact(sw, page) {
  console.log('\nCompact result card\n');
  await setPrefs(sw, { compactCard: 'auto', overlayTheme: 'light' });
  await go(page, '/light');
  await injectResult(sw, page, makeResult('Compact mode check'));
  let info = await overlayInfo(page);
  check('compact.auto-normal-window', info.card && !info.card.classes.includes('compact') && info.card.width > 400, JSON.stringify({ cls: info.card?.classes, width: info.card?.width }));

  await page.setViewportSize({ width: 640, height: 520 });
  await page.waitForTimeout(300);
  info = await overlayInfo(page);
  check(
    'compact.auto-small-window',
    info.card && info.card.classes.includes('compact') && info.card.width <= 352,
    JSON.stringify({ cls: info.card?.classes, width: info.card?.width }),
  );

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.waitForTimeout(300);
  info = await overlayInfo(page);
  check('compact.auto-restores-on-resize', info.card && !info.card.classes.includes('compact'), `cls=${info.card?.classes}`);
  await closeOverlay(page);

  await setPrefs(sw, { compactCard: 'always', overlayTheme: 'light' });
  await go(page, '/light');
  await injectResult(sw, page, makeResult('Compact always'));
  info = await overlayInfo(page);
  check('compact.always', info.card && info.card.classes.includes('compact'), `cls=${info.card?.classes}`);
  await closeOverlay(page);

  await setPrefs(sw, { compactCard: 'off', overlayTheme: 'light' });
  await go(page, '/light');
  await page.setViewportSize({ width: 640, height: 520 });
  await injectResult(sw, page, makeResult('Compact off'));
  info = await overlayInfo(page);
  check('compact.off-even-on-small-window', info.card && !info.card.classes.includes('compact'), `cls=${info.card?.classes}`);
  await page.setViewportSize({ width: 1280, height: 900 });
  await closeOverlay(page);
}

async function testAnimations(sw, page) {
  console.log('\nMotion + reduced motion\n');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await setPrefs(sw, { overlayTheme: 'light', compactCard: 'auto' });
  await go(page, '/light');
  await injectResult(sw, page, makeResult('Animation check'));
  let info = await overlayInfo(page);
  check(
    'motion.card-entrance-animation',
    info.card && info.card.animationName.includes('qo-card-in'),
    JSON.stringify({ cardAnimation: info.card?.animationName }),
  );
  check(
    'motion.box-has-smooth-transitions',
    info.boxStyle && info.boxStyle.transitionProperty.includes('left') && info.boxStyle.transitionDuration !== '0s',
    JSON.stringify({ prop: info.boxStyle?.transitionProperty, dur: info.boxStyle?.transitionDuration }),
  );
  await closeOverlay(page);

  // While dragging, transitions on the box are disabled for precise pointer tracking.
  await go(page, '/light');
  await armOverlay(sw);
  await waitHost(page);
  await page.waitForTimeout(500);
  const box = await page.locator('#txt').boundingBox();
  await page.mouse.move(box.x - 10, box.y - 10);
  await page.mouse.down();
  await page.mouse.move(box.x + 80, box.y + 40, { steps: 4 });
  info = await overlayInfo(page);
  const draggingInfo = info;
  await page.mouse.up();
  await page.waitForTimeout(80);
  const afterUp = await overlayInfo(page);
  check(
    'motion.drag-is-instant',
    draggingInfo.stageClass.includes('dragging') &&
      draggingInfo.boxStyle?.transitionDuration === '0s' &&
      !afterUp.stageClass.includes('dragging') &&
      afterUp.boxStyle?.transitionDuration !== '0s',
    JSON.stringify({ during: draggingInfo.boxStyle?.transitionDuration, after: afterUp.boxStyle?.transitionDuration, draggingCls: draggingInfo.stageClass }),
  );
  await closeOverlay(page);

  // Reduced motion: animations and transitions are switched off.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await go(page, '/light');
  await injectResult(sw, page, makeResult('Reduced motion check'));
  info = await overlayInfo(page);
  check(
    'motion.reduced-motion-disables-animations',
    info.card && info.card.animationName === 'none' && info.boxStyle?.transitionDuration === '0s',
    JSON.stringify({ cardAnimation: info.card?.animationName, boxTransition: info.boxStyle?.transitionDuration }),
  );
  await closeOverlay(page);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
}

async function testCheatsheet(sw, page) {
  console.log('\nKeyboard shortcut cheat sheet (?)\n');
  await setPrefs(sw, { overlayTheme: 'light' });
  await go(page, '/light');
  await armOverlay(sw);
  await waitHost(page);
  await page.waitForTimeout(500);
  await page.keyboard.press('Shift+/');
  await page.waitForTimeout(150);
  let info = await overlayInfo(page);
  check(
    'cheatsheet.opens-with-question-mark',
    info.cheatsheetOpen &&
      info.cheatsheetRows.length >= 12 &&
      info.cheatsheetRows.some((row) => /Alt\+Shift\+O/.test(row) && /Start an area selection/.test(row)) &&
      info.cheatsheetRows.some((row) => /Show or hide this cheat sheet/.test(row)),
    JSON.stringify({ open: info.cheatsheetOpen, rows: info.cheatsheetRows.length, first: info.cheatsheetRows[0] }),
  );
  // Keys are swallowed while the sheet is open (M must not toggle multi mode).
  await page.keyboard.press('m');
  await page.waitForTimeout(80);
  info = await overlayInfo(page);
  check('cheatsheet.blocks-overlay-keys', info.cheatsheetOpen && !/multi/.test(info.stageClass), `stage=${info.stageClass}`);

  await page.keyboard.press('Escape');
  await page.waitForTimeout(120);
  info = await overlayInfo(page);
  check('cheatsheet.esc-closes', !info.cheatsheetOpen && info.host, `open=${info.cheatsheetOpen}`);
  await page.keyboard.press('Shift+/');
  await page.waitForTimeout(120);
  const closePoint = await page.evaluate(() => {
    const root = document.getElementById('quickocr-host').shadowRoot;
    const btn = root.querySelector('.cheatsheet-layer .sheet-close');
    const r = btn.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await page.mouse.click(closePoint.x, closePoint.y);
  await page.waitForTimeout(120);
  info = await overlayInfo(page);
  check('cheatsheet.close-button', !info.cheatsheetOpen, `open=${info.cheatsheetOpen}`);
  await closeOverlay(page);

  // Typing "?" inside the editable result must insert a character, not open the sheet.
  await go(page, '/light');
  await injectResult(sw, page, makeResult('Type here'));
  await page.keyboard.type('?');
  await page.waitForTimeout(120);
  info = await overlayInfo(page);
  check(
    'cheatsheet.question-mark-in-text-is-text',
    !info.cheatsheetOpen && info.card?.text === '?',
    JSON.stringify({ open: info.cheatsheetOpen, text: info.card?.text }),
  );
  await closeOverlay(page);
}

async function testOfflineAndEngine(sw, page, context, extId) {
  console.log('\nOffline indicator + engine load/warm-up status\n');
  await setPrefs(sw, { overlayTheme: 'light', historyEnabled: false });
  await go(page, '/light');
  // Synthetic cold-read result carries the first-load pill; offline pill is always present.
  await injectResult(sw, page, makeResult('Cold read sample', { engineLoadMs: 4321, engineFirstLoadMs: 4321 }));
  let info = await overlayInfo(page);
  check(
    'offline.result-card-pill',
    info.card?.offlinePill === 'Offline · on this device' && info.offlineChipVisible && info.offlineChipText === 'Offline · on-device',
    JSON.stringify({ pill: info.card?.offlinePill, chip: info.offlineChipText }),
  );
  check(
    'engine.cold-read-pill',
    info.card?.pills.some((p) => p === 'First engine load: 4.3 s'),
    JSON.stringify(info.card?.pills),
  );
  await closeOverlay(page);

  // Settings engine card + status API (settings boot triggers a warm-up).
  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${extId}/settings.html`);
  await settings.waitForFunction(() => document.querySelectorAll('#language option').length > 5);
  await settings.waitForFunction(
    () => /Warm-up ready/.test(document.getElementById('engineWarmupText')?.textContent || ''),
    undefined,
    { timeout: 120000 },
  );
  const engineUi = await settings.evaluate(() => ({
    warmup: document.getElementById('engineWarmupText')?.textContent || '',
    warmupTone: document.getElementById('engineWarmup')?.className || '',
    load: document.getElementById('engineLoadText')?.textContent || '',
  }));
  check(
    'engine.settings-card-ready-and-timed',
    /Warm-up ready · English/.test(engineUi.warmup) && /ok/.test(engineUi.warmupTone) && /^First engine load: \d+\.\d+ s$/.test(engineUi.load),
    JSON.stringify(engineUi),
  );
  const status = await settings.evaluate(
    () =>
      new Promise((resolve) =>
        chrome.runtime.sendMessage({ type: 'LANGUAGE_STATUS', target: 'service-worker' }, (response) => resolve(response)),
      ),
  );
  const engine = status?.result?.engine || {};
  const warmup = status?.result?.warmup || {};
  check(
    'engine.status-api',
    engine.ready === true && typeof engine.firstLoadMs === 'number' && engine.firstLoadMs > 0 && warmup.status === 'ready' && Array.isArray(status?.result?.bundledLanguages) && status.result.bundledLanguages.includes('hin'),
    JSON.stringify({ engine, warmup, bundled: status?.result?.bundledLanguages }),
  );
  await settings.close();
  await page.bringToFront();
}

async function testSettingsBatch(sw, page, context, extId) {
  console.log('\nSettings: look & feel, rules, backup, history toggle, engine card\n');
  await sw.evaluate(async () => chrome.storage.local.remove('ocrSettings'));
  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${extId}/settings.html`);
  await settings.waitForFunction(() => document.querySelectorAll('#language option').length > 5);

  // New appearance controls.
  const look = await settings.evaluate(() => ({
    themes: [...document.querySelectorAll('#overlayTheme option')].map((o) => o.value),
    compact: [...document.querySelectorAll('#compactCard option')].map((o) => o.value),
    accents: [...document.querySelectorAll('#accentSwatches [data-accent]')].map((b) => [b.dataset.accent, b.textContent.trim(), b.getAttribute('aria-pressed')]),
    historyChecked: document.getElementById('historyEnabled')?.checked,
    historyLabel: document.querySelector('label[for="historyEnabled"] b')?.textContent || '',
    testLink: document.getElementById('openSetupTestLink')?.getAttribute('href'),
    hasExport: Boolean(document.getElementById('exportSettingsBtn')),
    hasImport: Boolean(document.getElementById('importSettingsBtn')),
    hasReplay: Boolean(document.getElementById('replayWalkthroughBtn')),
    hasClearHistory: Boolean(document.getElementById('clearHistoryBtn')),
  }));
  check(
    'settings.appearance-controls',
    JSON.stringify(look.themes) === JSON.stringify(['page', 'light', 'dark']) &&
      JSON.stringify(look.compact) === JSON.stringify(['auto', 'always', 'off']) &&
      look.accents.length === 7 &&
      look.accents[0][0] === 'indigo' &&
      look.accents[0][2] === 'true' &&
      look.accents.some((a) => a[0] === 'rose' && a[1] === 'Rose') &&
      look.historyChecked === false &&
      /Local-only read history/.test(look.historyLabel) &&
      look.testLink === 'setup-test.html' &&
      look.hasExport && look.hasImport && look.hasReplay && look.hasClearHistory,
    JSON.stringify(look),
  );

  const about = await settings.evaluate(() => {
    const card = document.querySelector('[data-quickocr-about="developer"]');
    if (!card) return null;
    return {
      name: card.querySelector('#about-title')?.textContent || '',
      eyebrow: card.querySelector('.about-eyebrow')?.textContent || '',
      role: card.querySelector('.about-role')?.textContent || '',
      bio: card.querySelector('.about-bio')?.textContent || '',
      stats: [...card.querySelectorAll('.about-stat')].map((s) => (s.textContent || '').replace(/\s+/g, ' ').trim()),
      links: [...card.querySelectorAll('.about-link-row a')].map((a) => a.getAttribute('href')),
      portfolio: card.querySelector('.about-portfolio')?.getAttribute('href') || '',
      sponsor: card.querySelector('.about-support .sponsor-btn')?.getAttribute('href') || '',
      sponsorText: (card.querySelector('.about-support .sponsor-btn')?.textContent || '').replace(/\s+/g, ' ').trim(),
      footerSponsor: (document.querySelector('footer a[href="https://github.com/sponsors/malikrajat"]')?.textContent || '').replace(/\s+/g, ' ').trim(),
      footer: document.querySelector('footer')?.textContent || '',
    };
  });
  check(
    'settings.about-developer-card',
    Boolean(about) &&
      about.name === 'Rajat Malik' &&
      about.eyebrow === 'About the developer' &&
      /Senior Lead Software Engineer at Siemens/.test(about.role) &&
      /15\+ years/.test(about.bio) &&
      about.stats.length === 4 &&
      about.stats[0].startsWith('15+') &&
      about.links.includes('https://rajatmalik.dev/') &&
      about.links.includes('https://github.com/malikrajat') &&
      about.links.includes('https://github.com/sponsors/malikrajat') &&
      about.links.includes('https://www.linkedin.com/in/errajatmalik/') &&
      about.sponsor === 'https://github.com/sponsors/malikrajat' &&
      about.sponsorText === 'Sponsor on GitHub' &&
      /Sponsor/.test(about.footerSponsor) &&
      about.portfolio === 'https://rajatmalik.dev/' &&
      /Built by Rajat Malik/.test(about.footer),
    JSON.stringify(about),
  );

  // Pick accent + theme + compact.
  await settings.click('#accentSwatches [data-accent="rose"]');
  await settings.selectOption('#overlayTheme', 'dark');
  await settings.selectOption('#compactCard', 'always');
  await settings.waitForTimeout(700);
  const afterLook = await settings.evaluate(async () => ({
    accentPressed: document.querySelector('#accentSwatches [data-accent="rose"]')?.getAttribute('aria-pressed'),
    accentVar: document.documentElement.style.getPropertyValue('--accent').trim(),
    stored: (await chrome.storage.local.get('ocrSettings')).ocrSettings,
  }));
  check(
    'settings.accent-theme-compact-saved',
    afterLook.accentPressed === 'true' &&
      afterLook.accentVar === '#e11d48' &&
      afterLook.stored.accentColor === 'rose' &&
      afterLook.stored.overlayTheme === 'dark' &&
      afterLook.stored.compactCard === 'always',
    JSON.stringify({ accentPressed: afterLook.accentPressed, accentVar: afterLook.accentVar, stored: { accentColor: afterLook.stored.accentColor, overlayTheme: afterLook.stored.overlayTheme, compactCard: afterLook.stored.compactCard } }),
  );

  // Per-site rules UI.
  await settings.fill('#siteRuleHost', 'https://www.Example.com/path');
  await settings.selectOption('#siteRuleAction', 'autoCopy');
  await settings.click('#addSiteRuleBtn');
  await settings.fill('#siteRuleHost', 'blocked.test');
  await settings.selectOption('#siteRuleAction', 'disabled');
  await settings.click('#addSiteRuleBtn');
  await settings.waitForTimeout(600);
  let rules = await settings.evaluate(() => [...document.querySelectorAll('#siteRulesList .rule-item')].map((li) => [li.dataset.host, li.querySelector('.rule-mode')?.textContent]));
  let storedRules = (await getStorage(sw, 'ocrSettings')).siteRules;
  check(
    'settings.rules-add-normalised',
    JSON.stringify(rules) === JSON.stringify([['example.com', 'Always auto-copy'], ['blocked.test', 'Never show the overlay']]) &&
      JSON.stringify(storedRules) === JSON.stringify([{ host: 'example.com', mode: 'autoCopy' }, { host: 'blocked.test', mode: 'disabled' }]),
    JSON.stringify({ rules, storedRules }),
  );
  await settings.fill('#siteRuleHost', 'not a host!!');
  await settings.click('#addSiteRuleBtn');
  await settings.waitForTimeout(100);
  const invalid = await settings.evaluate(() => ({
    error: document.getElementById('siteRuleError')?.textContent || '',
    count: document.querySelectorAll('#siteRulesList .rule-item').length,
  }));
  check('settings.rules-invalid-host', /Enter a website like example\.com\./.test(invalid.error) && invalid.count === 2, JSON.stringify(invalid));
  await settings.click('#siteRulesList [data-remove-host="example.com"]');
  await settings.waitForTimeout(400);
  rules = await settings.evaluate(() => [...document.querySelectorAll('#siteRulesList .rule-item')].map((li) => li.dataset.host));
  check('settings.rules-remove', JSON.stringify(rules) === JSON.stringify(['blocked.test']), JSON.stringify(rules));

  // Export settings as a JSON file.
  const [download] = await Promise.all([
    settings.waitForEvent('download', { timeout: 10000 }),
    settings.click('#exportSettingsBtn'),
  ]);
  const exportPath = await download.path();
  const exported = JSON.parse(fs.readFileSync(exportPath, 'utf8'));
  check(
    'settings.export-file',
    /^quickocr-settings-\d{8}-\d{4}\.json$/.test(download.suggestedFilename()) &&
      exported.app === 'quickocr' &&
      exported.schema === 1 &&
      exported.settings.accentColor === 'rose' &&
      exported.settings.overlayTheme === 'dark' &&
      exported.settings.compactCard === 'always' &&
      JSON.stringify(exported.settings.siteRules) === JSON.stringify([{ host: 'blocked.test', mode: 'disabled' }]) &&
      exported.settings.historyEnabled === false,
    JSON.stringify({ file: download.suggestedFilename(), accent: exported.settings?.accentColor, rules: exported.settings?.siteRules }),
  );

  // Change the form, then import the exported file back.
  await settings.selectOption('#overlayTheme', 'light');
  await settings.click('#accentSwatches [data-accent="blue"]');
  await settings.click('#siteRulesList [data-remove-host="blocked.test"]');
  await settings.waitForTimeout(500);
  await settings.setInputFiles('#importSettingsFile', {
    name: 'quickocr-settings.json',
    mimeType: 'application/json',
    buffer: fs.readFileSync(exportPath),
  });
  await settings.waitForFunction(
    async () => {
      const stored = (await chrome.storage.local.get('ocrSettings')).ocrSettings;
      return stored && stored.accentColor === 'rose' && stored.overlayTheme === 'dark';
    },
    undefined,
    { timeout: 8000 },
  );
  await settings.waitForTimeout(200);
  const imported = await settings.evaluate(async () => ({
    accent: document.querySelector('#accentSwatches [data-accent="rose"]')?.getAttribute('aria-pressed'),
    theme: document.getElementById('overlayTheme')?.value,
    compact: document.getElementById('compactCard')?.value,
    rules: [...document.querySelectorAll('#siteRulesList .rule-item')].map((li) => li.dataset.host),
    toast: document.getElementById('toast')?.textContent || '',
  }));
  check(
    'settings.import-file-restores-form-and-storage',
    imported.accent === 'true' && imported.theme === 'dark' && imported.compact === 'always' && JSON.stringify(imported.rules) === JSON.stringify(['blocked.test']) && /Settings imported\./.test(imported.toast),
    JSON.stringify(imported),
  );

  // Invalid import is rejected and leaves the settings untouched.
  await settings.setInputFiles('#importSettingsFile', {
    name: 'random.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ hello: 'world' })),
  });
  await settings.waitForTimeout(300);
  const badImport = await settings.evaluate(async () => ({
    status: document.getElementById('storageStatusText')?.textContent || '',
    stored: (await chrome.storage.local.get('ocrSettings')).ocrSettings.accentColor,
  }));
  check(
    'settings.import-invalid-rejected',
    /Import failed: That file is not a QuickOCR settings file\./.test(badImport.status) && badImport.stored === 'rose',
    JSON.stringify(badImport),
  );

  // History toggle: off by default, enabling keeps entries, disabling clears them; clear-all button.
  await sw.evaluate(async () =>
    chrome.storage.local.set({ readHistory: [{ id: 'x', text: 'Old read', confidence: 80, timestamp: Date.now() }] }),
  );
  await settings.click('label[for="historyEnabled"]');
  await settings.waitForFunction(async () => (await chrome.storage.local.get('ocrSettings')).ocrSettings.historyEnabled === true);
  check('settings.history-enable', true, 'historyEnabled=true');
  await settings.click('label[for="historyEnabled"]');
  await settings.waitForFunction(async () => {
    const stored = (await chrome.storage.local.get(['ocrSettings', 'readHistory']));
    return stored.ocrSettings.historyEnabled === false && stored.readHistory === undefined;
  });
  check('settings.history-disable-clears', true, 'historyEnabled=false and readHistory removed');

  await sw.evaluate(async () =>
    chrome.storage.local.set({ readHistory: [{ id: 'y', text: 'Another read', confidence: 85, timestamp: Date.now() }] }),
  );
  acceptNextDialog(settings);
  await settings.click('#clearHistoryBtn');
  await settings.waitForFunction(async () => (await chrome.storage.local.get('readHistory')).readHistory === undefined);
  const clearToast = await settings.locator('#toast').innerText();
  check('settings.clear-history-button', /Read history cleared/.test(clearToast), clearToast);

  // Replay walkthrough removes the seen flag.
  await sw.evaluate(async () => chrome.storage.local.set({ walkthroughSeen: true }));
  await settings.click('#replayWalkthroughBtn');
  await settings.waitForFunction(async () => (await chrome.storage.local.get('walkthroughSeen')).walkthroughSeen === undefined);
  const replayToast = await settings.locator('#toast').innerText();
  check('settings.replay-walkthrough', /The walkthrough will appear the next time/.test(replayToast), replayToast);

  // Engine status card was filled by the warm-up triggered on boot.
  const engineCard = await settings.evaluate(() => ({
    title: document.getElementById('engine-title')?.textContent || '',
    warmup: document.getElementById('engineWarmupText')?.textContent || '',
    load: document.getElementById('engineLoadText')?.textContent || '',
  }));
  check(
    'settings.engine-card',
    engineCard.title === 'Engine status' && /Warm-up ready/.test(engineCard.warmup) && /^First engine load: \d+\.\d+ s$/.test(engineCard.load),
    JSON.stringify(engineCard),
  );

  // Quick localisation check of the new cards (German labels).
  await settings.selectOption('#uiLanguage', 'de');
  await settings.waitForTimeout(300);
  const de = await settings.evaluate(() => ({
    appearance: document.getElementById('appearance-title')?.textContent || '',
    rules: document.getElementById('rules-title')?.textContent || '',
    engine: document.getElementById('engine-title')?.textContent || '',
    history: document.querySelector('label[for="historyEnabled"] b')?.textContent || '',
    accentRose: document.querySelector('#accentSwatches [data-accent="rose"]')?.textContent.trim() || '',
    aboutEyebrow: document.querySelector('.about-eyebrow')?.textContent || '',
    aboutRole: document.querySelector('.about-role')?.textContent || '',
    footer: document.querySelector('footer')?.textContent || '',
  }));
  check(
    'settings.german-new-cards',
    de.appearance === 'Darstellung' && de.rules === 'Regeln pro Website' && de.engine === 'Engine-Status' && de.history === 'Lokaler Leseverlauf' && de.accentRose === 'Rosé' && de.aboutEyebrow === 'Über den Entwickler' && /Frontend-Architekt/.test(de.aboutRole) && /Entwickelt von Rajat Malik/.test(de.footer),
    JSON.stringify(de),
  );
  await settings.selectOption('#uiLanguage', 'en');
  await settings.waitForTimeout(250);
  await settings.close();
  // The replay test cleared the seen flag; later overlay tests should not get the modal.
  await sw.evaluate(() => chrome.storage.local.set({ walkthroughSeen: true }));
  await page.bringToFront();
}

async function testSiteRulesRuntime(sw, page) {
  console.log('\nPer-site rules at runtime\n');
  // "Always auto-copy" overrides global autoCopy=false for 127.0.0.1.
  await setPrefs(sw, {
    autoRead: true,
    autoCopy: false,
    overlayTheme: 'light',
    siteRules: [{ host: '127.0.0.1', mode: 'autoCopy' }],
  });
  await go(page, '/long');
  await armOverlay(sw);
  await waitHost(page);
  await page.waitForTimeout(500);
  const box = await page.locator('#txt').boundingBox();
  await dragAround(page, box, 12);
  const text = await waitForResult(page, 150000);
  await page.waitForTimeout(350);
  const info = await overlayInfo(page);
  const clip = await readClipboard(page);
  const stored = await getStorage(sw, 'ocrSettings');
  check(
    'rules.auto-copy-override',
    /Always copy this text/i.test(text) &&
      /Copied automatically/.test(info.card?.copyState || '') &&
      clip === info.card?.text &&
      stored.autoCopy === false,
    JSON.stringify({ text, copyState: info.card?.copyState, clip, globalAutoCopy: stored.autoCopy }),
  );
  await closeOverlay(page);

  // "Never show the overlay" makes the overlay close itself immediately on that host.
  await setPrefs(sw, {
    autoRead: false,
    autoCopy: false,
    overlayTheme: 'light',
    siteRules: [{ host: '127.0.0.1', mode: 'disabled' }],
  });
  await go(page, '/long');
  await armOverlay(sw);
  // The injected overlay closes itself right after reading the rule; it may be
  // gone before a selector check could observe it, so simply wait and verify.
  await page.waitForTimeout(900);
  const afterDisable = await page.evaluate(() => ({
    host: Boolean(document.getElementById('quickocr-host')),
    active: document.activeElement?.tagName,
  }));
  check('rules.disabled-site-hides-overlay', afterDisable.host === false, JSON.stringify(afterDisable));
  await setPrefs(sw, {});
}

async function testSetupPage(sw, page, context, extId) {
  console.log('\n"Test my setup" page\n');
  await setPrefs(sw, { language: 'eng', autoCopy: false });
  const setup = await context.newPage();
  setup.on('pageerror', (error) => console.log('[setup pageerror]', error.message));
  await setup.goto(`chrome-extension://${extId}/setup-test.html`);
  await setup.waitForSelector('#checks [data-check]', { timeout: 20000 });
  // The page auto-runs; once the first run settles, run it again with a real click
  // (user gesture) so the clipboard check is exercised with activation.
  await setup.waitForFunction(
    () => {
      const summary = document.getElementById('summary');
      return Boolean(summary && summary.dataset.state !== 'running' && !document.getElementById('runBtn')?.disabled);
    },
    undefined,
    { timeout: 240000 },
  );
  await setup.click('#runBtn');
  await setup.waitForFunction(() => document.getElementById('runBtn')?.disabled === true, undefined, { timeout: 5000 }).catch(() => undefined);
  await setup.waitForFunction(
    () => {
      const summary = document.getElementById('summary');
      return Boolean(summary && summary.dataset.state !== 'running' && !document.getElementById('runBtn')?.disabled && document.querySelectorAll('#checks [data-check]').length >= 8);
    },
    undefined,
    { timeout: 240000 },
  );
  const result = await setup.evaluate(() => {
    const checks = {};
    document.querySelectorAll('#checks [data-check]').forEach((node) => {
      checks[node.dataset.check] = {
        status: node.dataset.status,
        title: node.querySelector('b')?.textContent || '',
        detail: node.querySelector('small')?.textContent || '',
      };
    });
    return {
      summaryState: document.getElementById('summary')?.dataset.state || '',
      summaryText: document.getElementById('summaryText')?.textContent || '',
      checks,
      title: document.title,
      badge: document.querySelector('.badge')?.textContent || '',
      genTitle: document.querySelector('header h1')?.textContent || '',
    };
  });
  const checks = result.checks;
  check(
    'setup.page-runs-and-summarises',
    result.genTitle === 'Test my setup' && /^QuickOCR · Test my setup$/.test(result.title) && result.summaryState === 'pass' && /Everything checked works\./.test(result.summaryText) && /Offline/.test(result.badge),
    JSON.stringify({ title: result.genTitle, state: result.summaryState, summary: result.summaryText }),
  );
  check(
    'setup.sample-ocr-english-german-hindi',
    ['ocr-eng', 'ocr-deu', 'ocr-hin'].every((id) => checks[id]?.status === 'pass') &&
      /Sample image · English/.test(checks['ocr-eng']?.title || '') &&
      /Sample image · German/.test(checks['ocr-deu']?.title || '') &&
      /Sample image · Hindi/.test(checks['ocr-hin']?.title || '') &&
      /Read in \d+\.\d+ s at \d+%/.test(checks['ocr-eng']?.detail || ''),
    JSON.stringify({ eng: checks['ocr-eng'], deu: checks['ocr-deu'], hin: checks['ocr-hin'] }),
  );
  check(
    'setup.engine-warmup-and-first-load',
    checks.engine?.status === 'pass' && /first engine load \d+\.\d+ s/.test(checks.engine?.detail || '') && checks.language?.status === 'pass' && /Built in/.test(checks.language?.detail || ''),
    JSON.stringify({ engine: checks.engine, language: checks.language }),
  );
  check(
    'setup.clipboard-storage-commands-offline',
    ['offline', 'clipboard', 'storage', 'commands'].every((id) => checks[id]?.status === 'pass') &&
      /shortcuts:.*Alt\+Shift\+O/i.test(checks.commands?.detail || ''),
    JSON.stringify({ offline: checks.offline?.status, clipboard: checks.clipboard, storage: checks.storage?.status, commands: checks.commands }),
  );
  const footer = await setup.evaluate(() => ({
    text: document.querySelector('footer')?.textContent || '',
    href: document.querySelector('footer a')?.getAttribute('href') || '',
    sponsorHref: document.querySelector('footer a[href="https://github.com/sponsors/malikrajat"]')?.getAttribute('href') || '',
    sponsorText: (document.querySelector('footer a[href="https://github.com/sponsors/malikrajat"]')?.textContent || '').replace(/\s+/g, ' ').trim(),
  }));
  check(
    'setup.developer-credit',
    /Built by Rajat Malik/.test(footer.text) &&
      footer.href === 'https://rajatmalik.dev/' &&
      footer.sponsorHref === 'https://github.com/sponsors/malikrajat' &&
      /Sponsor/.test(footer.sponsorText),
    JSON.stringify(footer),
  );

  // Localised in German (loads stored uiLanguage).
  await setPrefs(sw, { language: 'eng', autoCopy: false, uiLanguage: 'de' });
  await setup.reload();
  await setup.waitForFunction(
    () => {
      const summary = document.getElementById('summary');
      return Boolean(summary && summary.dataset.state !== 'running' && document.querySelectorAll('#checks [data-check]').length >= 8);
    },
    undefined,
    { timeout: 240000 },
  );
  const de = await setup.evaluate(() => ({
    lang: document.documentElement.lang,
    heading: document.querySelector('header h1')?.textContent || '',
    badge: document.querySelector('.badge')?.textContent || '',
    engine: document.querySelector('[data-check="engine"] b')?.textContent || '',
    deu: document.querySelector('[data-check="ocr-deu"] b')?.textContent || '',
    back: document.querySelector('a.ghost')?.getAttribute('href'),
  }));
  check(
    'setup.german-localised',
    de.lang === 'de' && de.heading === 'Setup testen' && de.engine === 'Aufwärmen der OCR-Engine' && de.deu === 'Beispielbild · Deutsch' && de.back === 'settings.html' && /Offline/.test(de.badge),
    JSON.stringify(de),
  );
  await setup.close();
  await setPrefs(sw, { uiLanguage: 'en' });
  await page.bringToFront();
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const testDist = prepareTestDist(root);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, ORIGIN);
    const html = fixtures[url.pathname] || fixtures['/light'];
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
    });
    if (!want('walkthrough')) {
      await sw.evaluate(() => chrome.storage.local.set({ walkthroughSeen: true }));
    }
    const page = await context.newPage();
    page.on('pageerror', (error) => console.log('[pageerror]', error.message));
    await page.goto(`${ORIGIN}/light`);
    await page.bringToFront();

    const steps = [
      ['walkthrough', () => testWalkthrough(sw, page)],
      ['close-controls', () => testCloseControls(sw, page)],
      ['themes', () => testThemesAndAccent(sw, page)],
      ['compact', () => testCompact(sw, page)],
      ['motion', () => testAnimations(sw, page)],
      ['cheatsheet', () => testCheatsheet(sw, page)],
      ['offline-engine', () => testOfflineAndEngine(sw, page, context, extId)],
      ['settings-batch', () => testSettingsBatch(sw, page, context, extId)],
      ['rules-runtime', () => testSiteRulesRuntime(sw, page)],
      ['setup-page', () => testSetupPage(sw, page, context, extId)],
    ];
    for (const [name, run] of steps) {
      if (!want(name)) continue;
      try {
        await run();
      } catch (error) {
        check(`${name}.completed`, false, String(error && error.message ? error.message : error).split('\n')[0]);
        await closeOverlay(page).catch(() => null);
        await page.setViewportSize({ width: 1280, height: 900 }).catch(() => null);
      }
    }
  } finally {
    await context.close();
    server.close();
  }

  const failed = report.filter((entry) => !entry.pass);
  console.log(`\n${report.length - failed.length}/${report.length} checks passed${failed.length ? `; ${failed.length} failed` : ''}`);
  if (failed.length) {
    console.log('Failed checks:');
    for (const entry of failed) console.log(`  - ${entry.name}: ${entry.detail}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('look & feel e2e failed:', error);
  process.exitCode = 1;
});
