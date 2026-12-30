/**
 * Offscreen OCR host.
 *
 * The MV3 service worker cannot spawn workers or run WebAssembly, so the
 * recognition engine lives here. This document is invisible, has no page
 * access, and is created on demand by the service worker.
 *
 * Offscreen documents only get the chrome.runtime API, so progress for the tab
 * that owns the job is handed back to the service worker, which relays it.
 *
 * Everything it needs is inside the extension package: Tesseract's worker,
 * its WASM core and the English model. No request leaves the device.
 */

import { OcrEngine, type EngineProgress } from './lib/engine';
import { BUNDLED_LANGUAGES } from './lib/languages';
import { getCachedLanguage, listCachedLanguages } from './lib/languageStore';
import { normalizePrefs, type RecognitionPrefs } from './lib/types';
import { MSG, TARGET } from './lib/protocol';

interface OffscreenRequest {
  type: string;
  target?: string;
  imageData?: string;
  prefs?: Partial<RecognitionPrefs>;
  requestId?: string;
  tabId?: number;
}

const log = (...args: unknown[]) => console.log('[QuickOCR:offscreen]', ...args);

/**
 * Load the bytes for a traineddata model.
 *
 * Bundled models come first: they ship with this build, so they are always the
 * version the engine was tested with. Downloaded models come from IndexedDB.
 */
async function resolveLanguage(code: string): Promise<Uint8Array | null> {
  if (BUNDLED_LANGUAGES.includes(code)) {
    try {
      const response = await fetch(chrome.runtime.getURL(`tesseract/lang-data/${code}.traineddata`));
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > 0) {
        log(`language ${code}: bundled copy (${bytes.byteLength} bytes)`);
        return bytes;
      }
    } catch (error) {
      log(`language ${code}: bundled copy unavailable`, error);
    }
  }

  const cached = await getCachedLanguage(code);
  if (cached && cached.byteLength > 0) {
    log(`language ${code}: downloaded copy (${cached.byteLength} bytes)`);
    return cached;
  }
  return null;
}

const engine = new OcrEngine(resolveLanguage);

/** The single job the engine is running, if any. */
let active: { requestId?: string; abort: (reason: Error) => void } | null = null;

/** Progress is relayed through the service worker, which owns tab messaging. */
function emitProgress(tabId: number | undefined, requestId: string | undefined, progress: EngineProgress): void {
  if (typeof tabId !== 'number') return;
  void chrome.runtime
    .sendMessage({ type: MSG.ocrProgressRelay, target: TARGET.serviceWorker, tabId, requestId, progress })
    .catch(() => undefined);
}

type WarmupStatus = 'idle' | 'running' | 'ready' | 'failed';

interface WarmupState {
  status: WarmupStatus;
  language?: string;
  durationMs?: number;
  startedAt?: number;
  finishedAt?: number;
  error?: string;
}

/** Last warm-up attempt, reported to the settings page and setup test. */
let warmupState: WarmupState = { status: 'idle' };

async function handleRecognize(message: OffscreenRequest) {
  // One job at a time: the engine has a single worker and a single progress
  // channel. The overlay shows this message, so the user knows what to do.
  if (active) throw new Error('Another capture is still being read. Wait a moment, or press Esc to cancel it.');
  if (!message.imageData) throw new Error('No image data supplied');

  const prefs = normalizePrefs(message.prefs);
  let abort!: (reason: Error) => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = reject;
  });
  cancelled.catch(() => undefined);
  active = { requestId: message.requestId, abort };
  const loadsBefore = engine.status.loads;

  try {
    const result = await Promise.race([
      engine.recognise(message.imageData, prefs, (progress) =>
        emitProgress(message.tabId, message.requestId, progress),
      ),
      cancelled,
    ]);
    log(
      `recognised ${result.text.length} chars at ${result.confidence.toFixed(1)}% confidence ` +
        `(${result.quality.passes} pass(es), ${result.quality.durationMs}ms, ${result.quality.bestVariant})`,
    );
    // Tell the result card when this read paid for an engine load (cold read).
    const after = engine.status;
    if (after.loads > loadsBefore) {
      return {
        ...result,
        engineLoadMs: after.lastLoadMs ?? undefined,
        engineFirstLoadMs: after.firstLoadMs ?? undefined,
      };
    }
    return result;
  } finally {
    active = null;
  }
}

async function handleMessage(message: OffscreenRequest): Promise<unknown> {
  switch (message.type) {
    case MSG.ocrRecognize:
      return await handleRecognize(message);

    case MSG.ocrWarmup: {
      const prefs = normalizePrefs(message.prefs);
      const startedAt = Date.now();
      warmupState = { status: 'running', language: prefs.language, startedAt };
      try {
        await engine.warmup(prefs);
        const finishedAt = Date.now();
        warmupState = {
          status: 'ready',
          language: prefs.language,
          startedAt,
          finishedAt,
          durationMs: finishedAt - startedAt,
        };
        return { ready: true, language: engine.currentLanguage, engine: engine.status, warmup: warmupState };
      } catch (error) {
        const finishedAt = Date.now();
        const text = error instanceof Error ? error.message : String(error);
        warmupState = {
          status: 'failed',
          language: prefs.language,
          startedAt,
          finishedAt,
          durationMs: finishedAt - startedAt,
          error: text,
        };
        throw error;
      }
    }

    case MSG.ocrStatus: {
      const cached = await listCachedLanguages();
      return {
        ready: true,
        cachedLanguages: cached,
        bundledLanguages: BUNDLED_LANGUAGES,
        engine: engine.status,
        warmup: warmupState,
      };
    }

    case MSG.ocrCancel: {
      active?.abort(new Error('Cancelled'));
      await engine.terminate();
      warmupState = { status: 'idle' };
      return { cancelled: true };
    }

    default:
      return undefined; // not ours
  }
}

chrome.runtime.onMessage.addListener((message: OffscreenRequest, _sender, sendResponse) => {
  // Only handle what is explicitly addressed to the offscreen host, otherwise
  // this document would also answer the service worker's own messages.
  if (!message || message.target !== TARGET.offscreen) return undefined;

  handleMessage(message)
    .then((result) => {
      if (result !== undefined) sendResponse({ ok: true, result });
    })
    .catch((error: unknown) => {
      const text = error instanceof Error ? error.message : String(error);
      log('request failed:', text);
      sendResponse({ ok: false, error: text });
    });

  return true; // async response
});

log('offscreen host ready');
