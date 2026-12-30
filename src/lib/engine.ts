/**
 * Offline recognition engine.
 *
 * Runs entirely inside the extension's offscreen document:
 *   1. decode the captured crop
 *   2. measure it (blur, contrast, text size, polarity)
 *   3. pick a preprocessing route, with a cheap probe pass when the crop is hard
 *   4. recognise with the variant that wins, refining once if quality is poor
 *   5. rebuild layout and report quality
 *
 * No network access and no language model: only Tesseract plus deterministic
 * image maths, so results are reproducible and nothing leaves the device.
 */

import { createWorker as createTesseractWorker } from 'tesseract.js';
import {
  analyseImage,
  buildVariants,
  imageDataToCanvas,
  cloneImageData,
  decodeImage,
  imageDataToPng,
  type AnalysisResult,
  type PreparedVariant,
} from './imaging';
import { alignWordConfidences, reconstructText } from './layout';
import { stageTessdata, TESSDATA_CACHE_PATH } from './tessdata';
import {
  normalizePrefs,
  type OCRResult,
  type QualityReport,
  type RecognitionPrefs,
  type DocumentProfile,
} from './types';

export interface EngineProgress {
  stage: 'decode' | 'analyse' | 'prepare' | 'probe' | 'recognize' | 'layout' | 'done';
  progress: number;
  status: string;
}

export type ProgressReporter = (progress: EngineProgress) => void;

/** Runtime facts about the engine worker, surfaced for warm-up/status UI. */
export interface EngineStatus {
  /** True while a Tesseract worker is loaded and ready. */
  ready: boolean;
  language: string;
  /** Duration of the first engine load in this session (ms), null before any load. */
  firstLoadMs: number | null;
  /** Duration of the most recent engine load (ms). */
  lastLoadMs: number | null;
  /** Timestamp of the most recent load. */
  loadedAt: number | null;
  /** How many workers have been created in this session. */
  loads: number;
}

export interface LanguagePack {
  code: string;
  /** Absolute URLs inside the extension, e.g. chrome-extension://<id>/tesseract/lang-data/eng.traineddata */
  bundledUrl?: string;
}

/** Language data loader supplied by the embedding context (bundled file or IndexedDB blob). */
export type LanguageResolver = (code: string) => Promise<Uint8Array | null>;

type EngineWorker = Awaited<ReturnType<typeof createTesseractWorker>>;

const PROBE_MAX_SIDE = 1000;
/** Below this probe confidence the extra refinement pass is worth the seconds. */
const PROBE_REFINE_THRESHOLD = 68;
/** Above this confidence we stop immediately - further passes rarely help. */
const GOOD_ENOUGH = 78;
/** Safety valve: never burn more than this on a single selection. */
const TIME_BUDGET_MS = 60_000;

function psmForProfile(profile: DocumentProfile, fallback: boolean, variantName: string): string {
  if (fallback) {
    // Second attempt: give Tesseract full page analysis so multi-column and
    // sparse layouts (receipts, slides, menus) get a second chance.
    return '3';
  }
  switch (profile) {
    case 'handwriting':
      return variantName.startsWith('binary') ? '6' : '11';
    case 'code':
      return '6';
    case 'screenshot':
      return '6';
    case 'document':
      return variantName.startsWith('binary') ? '6' : '4';
    default:
      return variantName.startsWith('binary') ? '6' : '4';
  }
}

export class OcrEngine {
  private worker: EngineWorker | null = null;
  private workerLanguage = '';
  private readonly resolveLanguage: LanguageResolver;

  constructor(resolveLanguage: LanguageResolver) {
    this.resolveLanguage = resolveLanguage;
  }

  get currentLanguage(): string {
    return this.workerLanguage;
  }

  get status(): EngineStatus {
    return {
      ready: Boolean(this.worker),
      language: this.workerLanguage,
      firstLoadMs: this.loadStats.firstLoadMs,
      lastLoadMs: this.loadStats.lastLoadMs,
      loadedAt: this.loadStats.loadedAt,
      loads: this.loadStats.loads,
    };
  }

  private loadStats: { firstLoadMs: number | null; lastLoadMs: number | null; loadedAt: number | null; loads: number } = {
    firstLoadMs: null,
    lastLoadMs: null,
    loadedAt: null,
    loads: 0,
  };

  /**
   * Warm the worker up so the first real capture does not pay for the WASM
   * and traineddata load (typically 1-4 seconds).
   */
  async warmup(prefs: Partial<RecognitionPrefs>, onProgress?: ProgressReporter): Promise<void> {
    await this.ensureWorker(normalizePrefs(prefs), onProgress);
  }

  async recognise(
    dataUrl: string,
    prefsInput: Partial<RecognitionPrefs>,
    onProgress?: ProgressReporter,
  ): Promise<OCRResult> {
    const prefs = normalizePrefs(prefsInput);
    const started = Date.now();
    this.runGeneration = this.generation;
    const report = (stage: EngineProgress['stage'], progress: number, status: string) =>
      onProgress?.({ stage, progress, status });

    report('decode', 0, 'Preparing capture');
    const decoded = await decodeImage(dataUrl);
    this.assertCurrent();

    report('analyse', 0.02, 'Measuring image quality');
    const analysis: AnalysisResult = analyseImage(decoded.imageData);

    report('prepare', 0.05, 'Enhancing image');
    const variants = buildVariants(decoded.imageData, prefs.preprocess, analysis);
    if (!variants.length) throw new Error('Could not prepare the captured image for OCR');
    if (analysis.warnings.length) {
      // Surfaced in the result window, not thrown: a poor capture can still be read.
      console.info('[QuickOCR] capture notes:', analysis.warnings.join('; '));
    }

    await this.ensureWorker(prefs, onProgress);
    this.assertCurrent();

    // ---- choose the winning variant, cheaply, when the crop looks hard -------
    const ambiguous =
      variants.length > 1 &&
      (analysis.sharpnessScore < 140 ||
        analysis.contrastRange < 110 ||
        prefs.documentProfile === 'handwriting' ||
        prefs.documentProfile === 'auto');

    let order = variants;
    if (ambiguous) {
      report('probe', 0.08, 'Testing recognition settings');
      const probe = await this.probe(decoded.imageData, variants, prefs, onProgress);
      if (probe) {
        order = [probe.winner, ...variants.filter((v) => v !== probe.winner)];
        if (probe.confidence >= PROBE_REFINE_THRESHOLD) {
          report('recognize', 0.2, 'Reading text');
        }
      }
    } else {
      report('recognize', 0.08, 'Reading text');
    }

    // ---- recognise, refining only when the first pass is not convincing ------
    let best: PassResult | null = null;
    let passes = 0;
    const maxPasses = Math.min(2, order.length);

    for (let i = 0; i < order.length && passes < maxPasses; i += 1) {
      if (Date.now() - started > TIME_BUDGET_MS) break;
      const variant = order[i];
      passes += 1;
      const from = 0.12 + (i * 0.6) / maxPasses;
      const to = 0.12 + ((i + 1) * 0.6) / maxPasses;
      const result = await this.runPass(variant, prefs, false, (p, status) => {
        report('recognize', from + (to - from) * p, status);
      });
      if (!best || result.meanConfidence > best.meanConfidence) best = result;
      if (best.meanConfidence >= GOOD_ENOUGH) break;
    }

    // ---- last resort: let Tesseract analyse the page itself ------------------
    if (best && best.meanConfidence < prefs.confidenceThreshold && Date.now() - started < TIME_BUDGET_MS) {
      passes += 1;
      const fallbackVariant = order[0];
      const result = await this.runPass(fallbackVariant, prefs, true, (p, status) => {
        report('recognize', 0.75 + 0.2 * p, status);
      });
      if (result.meanConfidence > best.meanConfidence) best = result;
    }

    if (!best) throw new Error('OCR produced no result');

    report('layout', 0.97, 'Rebuilding layout');
    const previewDataUrl = await imageDataToPng(best.variant.imageData).catch(() => undefined);

    const quality: QualityReport = {
      ...analysis,
      meanConfidence: best.meanConfidence,
      highConfidenceRatio: best.highConfidenceRatio,
      passes,
      bestVariant: best.variant.name,
      psm: best.psm,
      needsReview: best.meanConfidence < prefs.confidenceThreshold,
      durationMs: Date.now() - started,
    };

    report('done', 1, 'Done');
    return {
      text: best.text,
      confidence: best.meanConfidence,
      quality,
      previewDataUrl: previewDataUrl || undefined,
      wordConfidences: best.wordConfidences.length ? best.wordConfidences : undefined,
    };
  }

  /**
   * Stop the engine now. Any recognition still in flight is abandoned at its
   * next checkpoint, and no new worker is started for it.
   */
  async terminate(): Promise<void> {
    this.generation += 1;
    this.pendingWorker = null;
    const worker = this.worker;
    this.worker = null;
    this.workerLanguage = '';
    if (worker) {
      try {
        await worker.terminate();
      } catch {
        /* the worker may already be gone with the offscreen document */
      }
    }
  }

  // ---------------------------------------------------------------------------

  /** Bumped by terminate(); a job started under an older value must stop. */
  private generation = 0;
  /** The generation the running recognition was started under. */
  private runGeneration = 0;
  private pendingWorker: { language: string; promise: Promise<EngineWorker> } | null = null;

  private assertCurrent(): void {
    if (this.generation !== this.runGeneration) throw new Error('Cancelled');
  }

  /**
   * Return the ready worker for this language, creating it at most once.
   * A warm-up racing a capture shares the same creation instead of starting
   * a second WASM instance.
   */
  private ensureWorker(prefs: RecognitionPrefs, onProgress?: ProgressReporter): Promise<EngineWorker> {
    const language = prefs.language || 'eng';
    if (this.worker && this.workerLanguage === language) return Promise.resolve(this.worker);
    if (this.pendingWorker && this.pendingWorker.language === language) {
      return this.pendingWorker.promise;
    }
    const promise: Promise<EngineWorker> = this.createWorker(language, this.generation, onProgress).finally(() => {
      if (this.pendingWorker?.promise === promise) this.pendingWorker = null;
    });
    this.pendingWorker = { language, promise };
    return promise;
  }

  private async createWorker(
    language: string,
    generation: number,
    onProgress?: ProgressReporter,
  ): Promise<EngineWorker> {
    if (this.worker) {
      // Switching language: release the old worker directly. Calling
      // terminate() here would bump `generation` and make the generation check
      // below reject the very worker this run is creating (first read after a
      // language change always failed with "Cancelled").
      const previous = this.worker;
      this.worker = null;
      this.workerLanguage = '';
      try {
        await previous.terminate();
      } catch {
        /* the old worker may already be gone */
      }
    }

    const loadStarted = Date.now();
    this.loadReport = onProgress ?? null;
    onProgress?.({ stage: 'prepare', progress: 0.06, status: 'Loading OCR engine' });
    const langData = await this.resolveLanguage(language);
    if (generation !== this.generation) throw new Error('Cancelled');

    const base = chrome.runtime.getURL('tesseract/');
    const hasBytes = Boolean(langData && langData.byteLength > 0);
    if (!langData || !hasBytes) {
      // Without this check Tesseract would try to fetch the model by URL and
      // fail with an unreadable error. Tell the user what to do instead.
      throw new Error(
        `The ${language} language pack is not installed. Open QuickOCR settings, choose the language and download it once.`,
      );
    }
    // The verified bytes (bundled or downloaded) always win over anything cached.
    await stageTessdata(language, langData);

    const worker = await createTesseractWorker(language, undefined, {
      workerPath: `${base}worker.min.js`,
      corePath: `${base}core/tesseract-core-simd-lstm.wasm.js`,
      // Without bytes, Tesseract fetches `<lang>.traineddata` from langPath
      // (uncompressed in the build, hence gzip: false).
      langPath: `${base}lang-data`,
      cachePath: TESSDATA_CACHE_PATH,
      cacheMethod: hasBytes ? 'write' : 'none',
      // Load the worker straight from the package. A blob: wrapper cannot
      // importScripts() the extension file under the extension CSP.
      workerBlobURL: false,
      gzip: false,
      logger: (m: { status?: string; progress?: number }) => {
        if (!m || typeof m.progress !== 'number') return;
        const status = (m.status ?? 'Working').replace(/^\w/, (c) => c.toUpperCase());
        // During a recognition pass the sink owns the bar; otherwise this is
        // engine/traineddata loading and belongs in the loading slice.
        const personal = this.progressSink;
        if (personal) {
          personal(m.progress, status);
          return;
        }
        this.loadReport?.({
          stage: 'prepare',
          progress: 0.06 + Math.min(0.34, Math.max(0, m.progress) * 0.34),
          status,
        });
      },
    });

    if (generation !== this.generation) {
      // Cancelled while the engine was loading: do not keep a stray worker.
      await worker.terminate().catch(() => undefined);
      throw new Error('Cancelled');
    }
    this.worker = worker;
    this.workerLanguage = language;
    const elapsed = Math.max(0, Math.round(Date.now() - loadStarted));
    if (this.loadStats.firstLoadMs === null) this.loadStats.firstLoadMs = elapsed;
    this.loadStats.lastLoadMs = elapsed;
    this.loadStats.loadedAt = Date.now();
    this.loadStats.loads += 1;
    return worker;
  }

  private loadReport: ProgressReporter | null = null;

  private async runPass(
    variant: PreparedVariant,
    prefs: RecognitionPrefs,
    fallbackPsm: boolean,
    onProgress?: (progress: number, status: string) => void,
  ): Promise<PassResult> {
    this.assertCurrent();
    const worker = await this.ensureWorker(prefs, (progress) => {
      onProgress?.(Math.max(0.06, progress.progress), progress.status);
    });
    this.assertCurrent();
    if (!worker) throw new Error('OCR engine unavailable');

    const psm = psmForProfile(prefs.documentProfile, fallbackPsm, variant.name);
    this.progressSink = onProgress ?? null;

    try {
      // Tesseract.js accepts arbitrary Tesseract variables here; the bundled
      // typings only describe the tesseract.js-specific options.
      const params: Record<string, string> = {
        tessedit_pageseg_mode: psm,
        preserve_interword_spaces: prefs.preserveInterwordSpaces ? '1' : '0',
        // Telling Tesseract the real pixel density stops it from second-guessing
        // small crops (it otherwise assumes 70dpi and may rescale badly).
        user_defined_dpi: String(this.dpiFor(variant.imageData)),
      };

      const output = await worker.recognize(imageDataToCanvas(variant.imageData) as never, params as never);
      this.assertCurrent();

      const data = output.data as unknown as Parameters<typeof reconstructText>[0];
      const reconstructed = reconstructText(data, {
        preset: prefs.layoutPreset,
        preserveInterwordSpaces: prefs.preserveInterwordSpaces,
        dropLowConfidence: true,
      });

      onProgress?.(1, 'Text ready');

      return {
        variant,
        text: reconstructed.text,
        meanConfidence: reconstructed.meanConfidence,
        highConfidenceRatio: reconstructed.highConfidenceRatio,
        psm,
        lineCount: reconstructed.lineCount,
        wordConfidences: alignWordConfidences(data, reconstructed.text),
      };
    } finally {
      this.progressSink = null;
    }
  }

  /** Recognition progress from Tesseract, routed to the current pass callback. */
  private progressSink: ((progress: number, status: string) => void) | null = null;

  /**
   * Cheap probe: recognise a downscaled copy with each recipe and keep the best.
   * A downscaled probe is a good predictor of the full-resolution ranking while
   * costing a fraction of the time.
   */
  private async probe(
    source: ImageData,
    variants: PreparedVariant[],
    prefs: RecognitionPrefs,
    onProgress?: ProgressReporter,
  ): Promise<{ winner: PreparedVariant; confidence: number } | null> {
    const longSide = Math.max(source.width, source.height);
    if (longSide < 220) return null; // too small to downscale meaningfully

    let probeVariants: PreparedVariant[];
    try {
      const scale = Math.min(1, PROBE_MAX_SIDE / longSide);
      const small = cloneImageData(
        source,
        Math.round(source.width * scale),
        Math.round(source.height * scale),
      );
      probeVariants = buildVariants(small, { ...prefs.preprocess, upscale: 1 }, analyseImage(small));
    } catch {
      return null;
    }
    if (!probeVariants.length) return null;

    const candidates = probeVariants.slice(0, 3);
    let bestVariant: PreparedVariant | null = null;
    let bestConfidence = -1;

    for (let i = 0; i < candidates.length; i += 1) {
      // Map each probe recipe onto the closest full-resolution recipe by index.
      const mapped = variants[Math.min(i, variants.length - 1)];
      try {
        const result = await this.runPass(candidates[i], prefs, false, (p, status) =>
          onProgress?.({
            stage: 'probe',
            progress: 0.08 + (i + p) / (candidates.length * 30),
            status: `Choosing settings: ${status}`,
          }),
        );
        if (result.meanConfidence > bestConfidence) {
          bestConfidence = result.meanConfidence;
          bestVariant = mapped;
        }
      } catch {
        /* a failing probe recipe is not fatal */
      }
    }

    if (!bestVariant) return null;
    return { winner: bestVariant, confidence: bestConfidence };
  }

  /**
   * Tesseract otherwise guesses 70 dpi and rescales small crops badly. The
   * crops are upscaled to a text height in the 300 dpi class, so say that.
   */
  private dpiFor(_image: ImageData): number {
    return 300;
  }
}

interface PassResult {
  variant: PreparedVariant;
  text: string;
  meanConfidence: number;
  highConfidenceRatio: number;
  psm: string;
  lineCount: number;
  wordConfidences: number[];
}
