/**
 * Message protocol shared by every QuickOCR context.
 *
 * MV3 has three places that can receive `chrome.runtime.onMessage` in the same
 * extension (service worker, offscreen document, content script), so every
 * message carries an explicit `target`. Without it, the service worker would
 * happily re-process its own relayed messages and loop.
 */

export const TARGET = {
  serviceWorker: 'service-worker',
  offscreen: 'offscreen',
  content: 'content',
} as const;

export const MSG = {
  // content -> service worker
  captureTab: 'CAPTURE_TAB',
  recognize: 'RECOGNIZE',
  cancel: 'CANCEL_RECOGNITION',
  translate: 'TRANSLATE_TEXT',
  openSettings: 'OPEN_SETTINGS',
  openSponsor: 'OPEN_SPONSOR',

  // settings / service worker
  getSettings: 'GET_SETTINGS',
  updateSettings: 'UPDATE_SETTINGS',
  warmup: 'WARMUP',
  languageStatus: 'LANGUAGE_STATUS',

  // service worker -> offscreen
  ocrRecognize: 'OCR_RECOGNIZE',
  ocrWarmup: 'OCR_WARMUP',
  ocrStatus: 'OCR_STATUS',
  ocrCancel: 'OCR_CANCEL',

  // offscreen -> service worker (relayed to the owning tab)
  ocrProgressRelay: 'OCR_PROGRESS_RELAY',

  // service worker -> content
  ocrArm: 'OCR_ARM',
  ocrCapture: 'OCR_CAPTURE',
  ocrProgress: 'OCR_PROGRESS',
} as const;

/** Capture modes the service worker can ask the overlay to run directly. */
export type CaptureMode = 'window' | 'page';
