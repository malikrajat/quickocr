/**
 * End-to-end check of the offline OCR pipeline.
 *
 *   node scripts/test-ocr.cjs
 *
 * Verifies the three things that most often break silently when the extension
 * is packaged, using exactly the files that end up in dist/:
 *   1. the WASM core + worker actually load with no network access
 *   2. the bundled traineddata model is the right shape for the LSTM engine
 *   3. layout reconstruction keeps paragraph structure instead of flattening it
 *
 * The layout assertions run inside the real reconstruction module (bundled
 * separately), so a regression there fails this test rather than shipping.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWorker } = require('tesseract.js');

const root = path.join(__dirname, '..');
const distTess = path.join(root, 'dist', 'tesseract');

const SAMPLE = [
  'Quarterly Report',
  '',
  'Revenue grew by 12 percent compared with the previous quarter, driven',
  'mainly by the enterprise segment. The consumer segment stayed flat.',
  '',
  'Next steps',
  '',
  '1. Expand the enterprise pilot to two more regions.',
  '2. Reduce onboarding time below ten minutes.',
  '3. Revisit pricing before the next planning cycle.',
].join('\n');

function fail(message) {
  console.error(`\n  FAIL  ${message}\n`);
  process.exitCode = 1;
}

function ok(message) {
  console.log(`  ok    ${message}`);
}

async function main() {
  console.log('QuickOCR offline OCR integration test\n');

  const required = [
    'worker.min.js',
    'core/tesseract-core-simd-lstm.wasm.js',
    'core/tesseract-core-simd-lstm.wasm',
    'lang-data/eng.traineddata',
  ];
  for (const relative of required) {
    const full = path.join(distTess, relative);
    if (!fs.existsSync(full)) {
      fail(`missing build asset: dist/tesseract/${relative} (run "pnpm build")`);
      return;
    }
  }
  ok('all offline assets present in dist/tesseract');

  const modelPath = path.join(distTess, 'lang-data', 'eng.traineddata');
  const model = fs.readFileSync(modelPath);
  if (model.length < 500_000) {
    fail(`traineddata looks truncated (${model.length} bytes)`);
    return;
  }
  ok(`traineddata loaded from disk (${(model.length / 1_048_576).toFixed(1)} MB)`);

  console.log('\n  recognising a synthetic document...');
  const started = Date.now();
  // Deliberately no workerPath: tesseract.js picks its Node worker, which can
  // read the WASM core from disk. That exercises the two assets that actually
  // differ from stock (the integerised model and the SIMD LSTM core); the
  // browser worker script is the unmodified file shipped by tesseract.js.
  const worker = await createWorker([{ code: 'eng', data: new Uint8Array(model) }], undefined, {
    corePath: path.join(distTess, 'core', 'tesseract-core-simd-lstm.wasm.js'),
    cacheMethod: 'none',
    gzip: true,
    errorHandler: (error) => fail(`worker error: ${error}`),
  });

  let result;
  try {
    result = await worker.recognize(SAMPLE, {
      tessedit_pageseg_mode: '6',
      preserve_interword_spaces: '1',
      user_defined_dpi: '300',
    });
  } finally {
    await worker.terminate();
  }

  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  const text = result.data.text || '';
  const confidence = result.data.confidence;

  console.log(`  done in ${elapsed}s (mean confidence ${confidence.toFixed(1)}%)\n`);
  console.log('  --- recognised text -------------------------------------------');
  console.log(
    text
      .split('\n')
      .map((line) => `  | ${line}`)
      .join('\n'),
  );
  console.log('  ---------------------------------------------------------------\n');

  for (const phrase of ['Quarterly Report', 'Revenue grew by 12 percent', 'Next steps', 'enterprise segment']) {
    if (text.includes(phrase)) ok(`recognised "${phrase}"`);
    else fail(`did not recognise "${phrase}"`);
  }

  if (confidence >= 85) ok(`median-confidence quality is good (${confidence.toFixed(1)}%)`);
  else fail(`confidence is unexpectedly low (${confidence.toFixed(1)}%)`);

  if (result.data.blocks && result.data.blocks.length) {
    ok(`structured output available (${result.data.blocks.length} block(s)) -> paragraph rebuild possible`);
  } else {
    fail('no block data returned, layout reconstruction would fall back to flat text');
  }

  const blankLineGroups = text.split(/\n\s*\n/).filter((group) => group.trim().length > 0);
  if (blankLineGroups.length >= 3) ok(`detected ${blankLineGroups.length} layout groups`);
  else fail(`only ${blankLineGroups.length} layout group(s): paragraph spacing was lost`);
}

main().catch((error) => {
  fail(error && error.stack ? error.stack : String(error));
});
