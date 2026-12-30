/**
 * End-to-end check: loads dist/ as an unpacked extension in real Chromium,
 * renders text under hard conditions, drags a selection over each one, and
 * scores what the overlay returns. Also checks the interactions a user hits
 * in the first minute (reopen after Esc, result buttons, editing in the result).
 *
 *   pnpm build && node tests/e2e/ocr-e2e.cjs
 *
 * The toolbar click grants `activeTab`, which a headless run cannot perform, so
 * the test runs a copy of dist/ (.e2e-dist) that also lists the fixture host.
 * The shipped manifest is never modified.
 */

const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');

const root = path.join(__dirname, '..', '..');
const distSource = path.join(root, 'dist');
const { prepareTestDist } = require('./prepare-dist.cjs');
const dist = path.join(root, '.e2e-dist');
const PORT = 5057;
const PAGE_URL = `http://127.0.0.1:${PORT}/`;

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

const CASES = [
  {
    id: 'clean-document',
    expect: 'Quarterly Report revenue grew by twelve percent',
    style: 'background:#ffffff;color:#111;font:500 24px Georgia,serif;',
    text: 'Quarterly Report<br>Revenue grew by twelve percent',
  },
  {
    id: 'dark-mode',
    expect: 'npm install quickocr',
    style: 'background:#0d1117;color:#e6edf3;font:600 22px Consolas,monospace;',
    text: 'npm install quickocr',
  },
  {
    id: 'blurred',
    expect: 'Invoice total due',
    style: 'background:#ffffff;color:#111;font:600 22px Arial,sans-serif;filter:blur(1.3px);',
    text: 'Invoice total due',
  },
  {
    id: 'small-text',
    expect: 'Build succeeded in 4 seconds',
    style: 'background:#ffffff;color:#222;font:400 12px Arial,sans-serif;',
    text: 'Build succeeded in 4 seconds',
  },
  {
    id: 'low-contrast',
    expect: 'Draft copy watermark',
    style: 'background:#f1f1f1;color:#9a9a9a;font:600 24px Arial,sans-serif;',
    text: 'Draft copy watermark',
  },
  {
    id: 'script-handwriting',
    expect: 'Remember milk',
    style: 'background:#fffbe6;color:#1d3d91;font:400 34px "Segoe Script","Comic Sans MS",cursive;',
    text: 'Remember milk',
  },
  {
    id: 'tiny-10px',
    expect: 'Version 2.4.1 released',
    style: 'background:#ffffff;color:#222;font:400 10px Arial,sans-serif;',
    text: 'Version 2.4.1 released',
  },
  {
    id: 'heavy-blur',
    expect: 'Invoice total due',
    style: 'background:#ffffff;color:#111;font:600 22px Arial,sans-serif;filter:blur(2.4px);',
    text: 'Invoice total due',
  },
  {
    id: 'striped-texture',
    expect: 'Caption 00:14',
    style: 'background:repeating-linear-gradient(45deg,#ffffff 0 3px,#dcdcdc 3px 6px);color:#111;font:700 24px Arial,sans-serif;',
    text: 'Caption 00:14',
  },
  {
    id: 'rotated-3deg',
    expect: 'Rotated heading',
    style: 'background:#ffffff;color:#111;font:600 24px Arial,sans-serif;transform:rotate(3deg);',
    text: 'Rotated heading',
  },
  {
    id: 'two-line-paragraph',
    expect: 'Ship the build on Friday after review',
    style: 'background:#ffffff;color:#111;font:400 18px Arial,sans-serif;',
    text: 'Ship the build on Friday<br>after review',
  },
];

function pageHtml() {
  const blocks = CASES.map(
    (c, i) =>
      `<section data-case="${c.id}" style="position:absolute;left:${40 + Math.floor(i / 6) * 640}px;top:${40 + (i % 6) * 120}px;width:560px;height:90px;padding:12px;box-sizing:border-box;${c.style}"><div style="white-space:nowrap">${c.text}</div></section>`,
  ).join('');
  return `<!doctype html><meta charset="utf-8"><title>QuickOCR fixture</title><body style="margin:0;width:1280px;height:900px;position:relative;background:#fff">${blocks}</body>`;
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

function similarity(got, expected) {
  const norm = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();
  const g = norm(got);
  const e = norm(expected);
  if (!e) return 0;
  return Math.max(0, 1 - levenshtein(g, e) / Math.max(g.length, e.length));
}

/** Start the overlay the way the toolbar button does (inject, or re-arm if loaded). */
async function armOverlay(sw) {
  await sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const id = tab.id;
    const [loaded] = await chrome.scripting.executeScript({
      target: { tabId: id },
      func: () => Boolean(window.__QUICKOCR_LOADED__),
    });
    if (loaded?.result) {
      await chrome.tabs.sendMessage(id, { type: 'OCR_ARM', target: 'content' }).catch(() => null);
    } else {
      await chrome.scripting.executeScript({ target: { tabId: id }, files: ['content-selection.js'] });
    }
  });
}

async function dragOver(page, box, pad = 6) {
  await page.mouse.move(box.x - pad, box.y - pad);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width + pad, box.y + box.height + pad, { steps: 8 });
  await page.mouse.up();
}

async function readCase(page, c) {
  await page.goto(PAGE_URL);
  await page.bringToFront();
  const box = await page.locator(`[data-case="${c.id}"]`).boundingBox();
  await armOverlay(page.context().serviceWorkers()[0]);
  await page.waitForSelector('#quickocr-host', { state: 'attached', timeout: 10000 });
  await dragOver(page, box);
  const started = Date.now();
  await page.keyboard.press('Enter');
  let text = '';
  let error = '';
  try {
    await page.waitForSelector('[data-quickocr="result"]', { timeout: 150000 });
    text = await page.locator('[data-quickocr="result"] .text').innerText();
  } catch (err) {
    error = await shadowText(page, '.toast.visible').catch(() => (err instanceof Error ? err.message : String(err)));
  }
  return {
    case: c.id,
    score: text ? similarity(text, c.expect) : 0,
    got: text.replace(/\s+/g, ' ').slice(0, 90),
    seconds: ((Date.now() - started) / 1000).toFixed(1),
    error,
  };
}

/** Read text from inside the overlay's shadow root (not reachable via locators). */
function shadowText(page, selector) {
  return page.evaluate((sel) => {
    const host = document.getElementById('quickocr-host');
    return host?.shadowRoot?.querySelector(sel)?.textContent ?? '';
  }, selector);
}

function shadowCount(page, selector) {
  return page.evaluate(
    (sel) => document.getElementById('quickocr-host')?.shadowRoot?.querySelectorAll(sel).length ?? 0,
    selector,
  );
}

/** Click a button inside the overlay's shadow root by its text. */
function clickShadowButton(page, label) {
  return page.evaluate((text) => {
    const root = document.getElementById('quickocr-host')?.shadowRoot;
    const button = [...(root?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === text);
    if (!button) return false;
    const rect = button.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  }, label);
}

async function clickShadowButtonAt(page, label) {
  const point = await clickShadowButton(page, label);
  if (!point) throw new Error(`no button "${label}"`);
  await page.mouse.click(point.x, point.y);
}

async function interactionChecks(page, sw) {
  const out = [];
  const record = (name, pass, detail) => out.push({ name, pass, detail });

  // 1. Esc closes the overlay; the toolbar must bring it back.
  await page.goto(PAGE_URL);
  await page.bringToFront();
  await armOverlay(sw);
  await page.waitForSelector('#quickocr-host', { state: 'attached' });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  const closed = (await page.locator('#quickocr-host').count()) === 0;
  await armOverlay(sw);
  await page.waitForTimeout(250);
  const reopened = (await page.locator('#quickocr-host').count()) === 1;
  record('reopen-after-esc', closed && reopened, `closed=${closed} reopened=${reopened}`);

  // 2. Auto-read: releasing the mouse on a new box must start the read by itself
  //    (no Enter), and the Copy button must work without closing the card.
  const box = await page.locator('[data-case="clean-document"]').boundingBox();
  await dragOver(page, box);
  let autoRead = true;
  try {
    await page.waitForSelector('[data-quickocr="result"]', { timeout: 150000 });
  } catch {
    autoRead = false;
  }
  record('auto-read-on-release', autoRead, `result after drag alone=${autoRead}`);
  if (!autoRead) throw new Error('no result from a drag alone; remaining checks need one');
  await clickShadowButtonAt(page, 'Copy');
  await page.waitForTimeout(250);
  const survived = (await shadowCount(page, '[data-quickocr="result"]')) === 1;
  record('result-buttons-survive-click', survived, `result card still open after Copy=${survived}`);

  // 3. Enter and arrows typed inside the editable text must not start a new read.
  const progressBefore = await shadowCount(page, '.progress.visible');
  await page.evaluate(() => {
    const root = document.getElementById('quickocr-host').shadowRoot;
    root.querySelector('.text').focus();
  });
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  const busy = (await shadowCount(page, '.progress.visible')) > progressBefore;
  record('keys-in-result-are-text', !busy, `new read started from typing=${busy}`);

  // 4. Esc in the result card closes the card and the whole overlay/shadow.
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  const cardGone = (await shadowCount(page, '[data-quickocr="result"]')) === 0;
  const overlayGone = (await page.locator('#quickocr-host').count()) === 0;
  record('esc-closes-result', cardGone && overlayGone, `card removed=${cardGone} overlay removed=${overlayGone}`);
  await armOverlay(sw);
  await page.waitForSelector('#quickocr-host', { state: 'attached', timeout: 10000 });
  await page.waitForTimeout(350);

  // 5. Cancel during a read: the late answer must not appear.
  await page.waitForTimeout(100);
  const box2 = await page.locator('[data-case="blurred"]').boundingBox();
  await dragOver(page, box2);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(400);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(25000);
  const lateCard = (await shadowCount(page, '[data-quickocr="result"]')) > 0;
  record('cancel-drops-late-result', !lateCard, `result appeared after cancel=${lateCard}`);

  // 6. Next read works after a cancel.
  await page.keyboard.press('Escape').catch(() => null);

  // 7. Ctrl+Enter copies the result and closes the card in one keystroke.
  await page.waitForTimeout(200);
  const box3 = await page.locator('[data-case="clean-document"]').boundingBox();
  await dragOver(page, box3);
  let secondRead = true;
  try {
    await page.waitForSelector('[data-quickocr="result"]', { timeout: 150000 });
  } catch {
    secondRead = false;
  }
  if (secondRead) {
    await page.evaluate(() => {
      document.getElementById('quickocr-host').shadowRoot.querySelector('.text').focus();
    });
    await page.keyboard.press('Control+Enter');
    await page.waitForTimeout(400);
  }
  const finished = secondRead && (await shadowCount(page, '[data-quickocr="result"]')) === 0;
  record('ctrl-enter-copies-and-closes', finished, `read again=${secondRead} card closed=${finished}`);
  return out;
}

async function main() {
  prepareTestDist(root);

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(pageHtml());
  });
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

  const userDir = path.join(root, '.e2e-profile');
  fs.rmSync(userDir, { recursive: true, force: true });
  const context = await chromium.launchPersistentContext(userDir, {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--no-first-run'],
    viewport: { width: 1280, height: 900 },
  });

  const only = process.env.QUICKOCR_ONLY ? new Set(process.env.QUICKOCR_ONLY.split(',')) : null;
  const report = [];
  try {
    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceWorker', { timeout: 15000 });
    if (process.env.QUICKOCR_DEBUG) {
      sw.on('console', (m) => console.log('[sw]', m.type(), m.text()));
    }
    // The extension opens its settings page on first install; close it so the
    // fixture tab is the active tab (the toolbar click cannot be simulated in a
    // headless run, so activeTab rests on the test page being in front).
    await sw.evaluate(async () => {
      const tabs = await chrome.tabs.query({});
      for (const tab of tabs) {
        if (tab.url && tab.url.includes('settings.html')) await chrome.tabs.remove(tab.id);
      }
      // Legacy suite: skip the first-run walkthrough so drags work immediately.
      await chrome.storage.local.set({ walkthroughSeen: true });
    });
    const page = await context.newPage();
    if (process.env.QUICKOCR_DEBUG) {
      page.on('console', (m) => console.log('[page]', m.type(), m.text()));
      page.on('pageerror', (e) => console.log('[pageerror]', e.message));
    }
    await page.goto(PAGE_URL);
    await page.bringToFront();

    console.log('\nOCR accuracy (similarity to the rendered text)\n');
    for (const c of CASES) {
      if (only && !only.has(c.id)) continue;
      let r;
      try {
        r = await readCase(page, c);
      } catch (err) {
        r = { case: c.id, score: 0, got: '', seconds: '-', error: String(err.message).split('\n')[0] };
      }
      report.push(r);
      const pct = String(Math.round(r.score * 100)).padStart(3);
      console.log(`  ${c.id.padEnd(20)} ${pct}%  ${String(r.seconds).padStart(6)}s  got="${r.got}"${r.error ? `  error="${r.error}"` : ''}`);
      await page.keyboard.press('Escape').catch(() => null);
      await page.keyboard.press('Escape').catch(() => null);
    }

    if (!only || only.has('interaction')) {
      console.log('\nInteraction checks\n');
      try {
        const checks = await interactionChecks(page, sw);
        for (const c of checks) {
          report.push(c);
          console.log(`  ${c.name.padEnd(28)} ${c.pass ? 'PASS' : 'FAIL'}  ${c.detail}`);
        }
      } catch (err) {
        console.log(`  interaction checks aborted: ${String(err.message).split('\n')[0]}`);
      }
    }
  } finally {
    await context.close();
    server.close();
  }
  console.log('');
  return report;
}

main().catch((error) => {
  console.error('e2e failed:', error);
  process.exitCode = 1;
});
