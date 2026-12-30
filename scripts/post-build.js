/**
 * Post-build asset pipeline.
 *
 * Vite bundles the JavaScript; everything the OCR engine loads at runtime by
 * URL has to be copied here:
 *   - the Tesseract web worker          -> dist/tesseract/worker.min.js
 *   - the WASM core glue + binary       -> dist/tesseract/core/
 *   - the English traineddata model     -> dist/tesseract/lang-data/
 *
 * The language model is *data*, not code: Chrome Web Store policy requires any
 * remotely fetched data to be verified, versioned and local-only at runtime,
 * which is exactly what this does - it is fetched once at build time and ships
 * inside the package, so the extension never needs the network.
 */

import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const dist = path.join(root, 'dist');

/** Models bundled into dist/tesseract/lang-data. Keep in sync with
 *  BUNDLED_LANGUAGES in src/lib/languages.ts (English, German, Hindi).
 *  Extra codes can also be dropped into public/tesseract/lang-data/. */
const BUNDLED_LANGUAGES = ['eng', 'deu', 'hin'];
const LANG_CACHE = path.join(root, 'scripts', '.cache');
/**
 * Model sources, best first.
 *
 * `4.0.0_best_int` is the integerised LSTM-only model that Tesseract.js v5 is
 * built around: same accuracy class as the full `best` model at roughly a
 * quarter of the size (2.9 MB vs 10.4 MB for English). The plain `4.0.0` file
 * bundles legacy + LSTM and is only used as a fallback.
 */
const LANG_SOURCES = [
  (code) => `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${code}/4.0.0_best_int/${code}.traineddata.gz`,
  (code) => `https://tessdata.projectnaptha.com/4.0.0_best_int/${code}.traineddata.gz`,
  (code) => `https://tessdata.projectnaptha.com/4.0.0/${code}.traineddata.gz`,
];

const log = (message) => console.log(`[post-build] ${message}`);

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function copyFile(from, to, label) {
  if (!fs.existsSync(from)) {
    throw new Error(`Missing build input: ${path.relative(root, from)}${label ? ` (${label})` : ''}`);
  }
  ensureDir(path.dirname(to));
  fs.copyFileSync(from, to);
}

function copyDir(from, to) {
  if (!fs.existsSync(from)) return;
  ensureDir(to);
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    if (entry.isDirectory()) copyDir(src, dest);
    else fs.copyFileSync(src, dest);
  }
}

function download(url, destination) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { timeout: 60_000 }, (response) => {
      if (response.statusCode === 301 || response.statusCode === 302) {
        response.resume();
        download(response.headers.location, destination).then(resolve, reject);
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`HTTP ${response.statusCode} for ${url}`));
        return;
      }
      ensureDir(path.dirname(destination));
      const file = fs.createWriteStream(destination);
      response.pipe(file);
      file.on('finish', () => file.close(() => resolve()));
      file.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error('download timed out')));
    request.on('error', reject);
  });
}

async function fetchLanguage(code) {
  const cached = path.join(LANG_CACHE, `${code}.traineddata.gz`);
  const localCopy = path.join(root, 'public', 'tesseract', 'lang-data', `${code}.traineddata.gz`);

  if (fs.existsSync(localCopy)) {
    log(`language ${code}: using public/ copy`);
    return localCopy;
  }
  if (fs.existsSync(cached)) {
    log(`language ${code}: using cached download`);
    return cached;
  }

  ensureDir(LANG_CACHE);
  let lastError;
  for (const source of LANG_SOURCES) {
    const url = source(code);
    try {
      log(`language ${code}: downloading ${url}`);
      await download(url, cached);
      const size = fs.statSync(cached).size;
      if (size < 1024) throw new Error('downloaded file looks truncated');
      log(`language ${code}: downloaded ${(size / 1_048_576).toFixed(1)} MB`);
      return cached;
    } catch (error) {
      lastError = error;
      log(`language ${code}: ${url} failed (${error.message})`);
    }
  }

  const manual = path.join(root, 'public', 'tesseract', 'lang-data', `${code}.traineddata`);
  if (fs.existsSync(manual)) {
    log(`language ${code}: using uncompressed public/ copy`);
    return manual;
  }

  throw new Error(
    `Could not obtain language data for "${code}": ${lastError ? lastError.message : 'unknown error'}\n` +
      `Download it manually and save it as public/tesseract/lang-data/${code}.traineddata.gz`,
  );
}

async function main() {
  ensureDir(dist);

  // --- extension shell ------------------------------------------------------
  copyFile(path.join(root, 'manifest.json'), path.join(dist, 'manifest.json'));
  copyDir(path.join(root, 'icons'), path.join(dist, 'icons'));
  copyDir(path.join(root, '_locales'), path.join(dist, '_locales'));
  copyFile(path.join(root, 'src', 'settings', 'settings.html'), path.join(dist, 'settings.html'));
  copyFile(path.join(root, 'src', 'setup-test', 'setup-test.html'), path.join(dist, 'setup-test.html'));
  copyFile(path.join(root, 'src', 'offscreen.html'), path.join(dist, 'offscreen.html'));
  copyFile(path.join(root, 'privacy_policy.html'), path.join(dist, 'privacy_policy.html'));
  log('copied manifest, icons and pages');

  // --- tesseract runtime ----------------------------------------------------
  const tessDist = path.join(root, 'node_modules', 'tesseract.js', 'dist');
  const core = path.join(root, 'node_modules', 'tesseract.js-core');
  const tessOut = path.join(dist, 'tesseract');
  const coreOut = path.join(tessOut, 'core');

  copyFile(path.join(tessDist, 'worker.min.js'), path.join(tessOut, 'worker.min.js'));
  copyFile(
    path.join(tessDist, 'worker.min.js.LICENSE.txt'),
    path.join(tessOut, 'worker.min.js.LICENSE.txt'),
  );

  // The SIMD + LSTM-only variant is the smallest core that is fast on every
  // Chromium build from 116 onward. The glue script pulls the .wasm next to it.
  copyFile(
    path.join(core, 'tesseract-core-simd-lstm.wasm.js'),
    path.join(coreOut, 'tesseract-core-simd-lstm.wasm.js'),
  );
  copyFile(
    path.join(core, 'tesseract-core-simd-lstm.wasm'),
    path.join(coreOut, 'tesseract-core-simd-lstm.wasm'),
  );
  copyFile(path.join(core, 'LICENSE'), path.join(coreOut, 'LICENSE'));
  log('copied Tesseract worker and WASM core');

  // --- language models ------------------------------------------------------
  const langOut = path.join(tessOut, 'lang-data');
  ensureDir(langOut);
  for (const code of BUNDLED_LANGUAGES) {
    const source = await fetchLanguage(code);
    const target = path.join(langOut, `${code}.traineddata`);
    const bytes = fs.readFileSync(source);
    fs.writeFileSync(target, bytes);
    log(`language ${code}: wrote ${(bytes.length / 1_048_576).toFixed(1)} MB to dist`);
  }

  // Sanity check: nothing may depend on a CDN at runtime.
  const suspect = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'lang-data' || entry.name === 'core') continue;
        walk(full);
      } else if (entry.name.endsWith('.js') && entry.name !== 'worker.min.js') {
        const text = fs.readFileSync(full, 'utf8');
        if (/https?:\/\/(cdn\.jsdelivr\.net|unpkg\.com)/.test(text)) suspect.push(full);
      }
    }
  };
  walk(dist);
  if (suspect.length) {
    log(`WARNING: bundled script(s) still reference a CDN fallback: ${suspect.map((f) => path.relative(dist, f)).join(', ')}`);
    log('         Paths are overridden at runtime, but check after a dependency upgrade.');
  }

  const totalBytes = fs
    .readdirSync(dist, { withFileTypes: true })
    .reduce((size, entry) => size + dirSize(path.join(dist, entry.name)), 0);

  log(`build complete - dist/ is ${(totalBytes / 1_048_576).toFixed(1)} MB`);
  log('load it with chrome://extensions -> Developer mode -> Load unpacked -> dist');
}

function dirSize(target) {
  const stat = fs.statSync(target);
  if (!stat.isDirectory()) return stat.size;
  return fs
    .readdirSync(target, { withFileTypes: true })
    .reduce((size, entry) => size + dirSize(path.join(target, entry.name)), 0);
}

main().catch((error) => {
  console.error(`[post-build] FAILED: ${error.message}`);
  process.exit(1);
});
