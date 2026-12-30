// Developer probe: send one fixture crop straight to the offscreen engine and print its report.
const path = require('node:path'); const fs = require('node:fs'); const http = require('node:http');
const root = path.join(__dirname, '..', '..');
const { prepareTestDist } = require('./prepare-dist.cjs');
const dist = prepareTestDist(root);
const { chromium } = require(path.join(root, '..', 'quickocr', 'node_modules', 'playwright'));
const style = process.env.PROBE_STYLE || 'background:#fff;color:#111;font:600 22px Arial,sans-serif;filter:blur(2.4px);';
const text = process.env.PROBE_TEXT || 'Invoice total due';
(async () => {
  const server = http.createServer((q, r) => { r.writeHead(200, {'content-type':'text/html'}); r.end(`<body style="margin:0"><div id="t" style="position:absolute;left:40px;top:40px;width:560px;height:90px;padding:12px;box-sizing:border-box;${style}"><div style="white-space:nowrap">${text}</div></div></body>`); });
  await new Promise(r => server.listen(5057, '127.0.0.1', r));
  const userDir = path.join(root, '.e2e-profile-debug'); fs.rmSync(userDir, { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(userDir, { channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--no-first-run'] });
  let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent('serviceWorker');
  const extId = new URL(sw.url()).host;
  const page = await ctx.newPage(); await page.goto('http://127.0.0.1:5057/'); await page.bringToFront();
  const box = await page.locator('#t').boundingBox();
  const png = await page.screenshot({ clip: box });
  const dataUrl = 'data:image/png;base64,' + png.toString('base64');
  fs.writeFileSync(path.join(root, '.e2e-probe.png'), png);
  const off = await ctx.newPage();
  off.on('console', m => { if (m.text().includes('QuickOCR')) console.log('[offscreen]', m.text().slice(0, 300)); });
  await off.goto(`chrome-extension://${extId}/offscreen.html`);
  const profiles = (process.env.PROBE_PROFILES || 'auto').split(',');
  for (const profile of profiles) {
    const res = await sw.evaluate(({ dataUrl, profile }) => new Promise((resolve) => {
      const t = setTimeout(() => resolve({ timeout: true }), 120000);
      chrome.runtime.sendMessage({ type: 'OCR_RECOGNIZE', target: 'offscreen', imageData: dataUrl, prefs: { documentProfile: profile } }, (r) => { clearTimeout(t); resolve(r ?? { err: chrome.runtime.lastError?.message }); });
    }), { dataUrl, profile });
    const r = res.result;
    if (!r) { console.log(profile, JSON.stringify(res).slice(0, 300)); continue; }
    const q = r.quality;
    console.log(`profile=${profile} text="${r.text}" conf=${Math.round(r.confidence)} passes=${q.passes} variant=${q.bestVariant} psm=${q.psm} sharp=${Math.round(q.sharpnessScore)} textH=${q.estimatedTextHeight} inverted=${q.inverted} bg=${q.background} warn=${q.warnings.join('|')} ms=${q.durationMs}`);
  }
  await ctx.close(); server.close();
})().catch(e => { console.error('FAILED', e); process.exit(1); });
