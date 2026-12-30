/**
 * Shared types for the QuickOCR offline recognition pipeline.
 *
 * These types are used by the service worker, the offscreen OCR host and the
 * content script. They intentionally contain no DOM-only or chrome-only API
 * references so they stay safe to import from any context.
 */

import { UI_LANGUAGE_PREFS, type UiLanguagePref } from './i18n';
import { ACCENT_IDS, COMPACT_MODES, OVERLAY_THEMES, type CompactMode, type OverlayTheme } from './appearance';
import { normalizeSiteRules, type SiteRule } from './siteRules';

/** What kind of content the user selected. Drives preprocessing + Tesseract params. */
export type DocumentProfile = 'auto' | 'document' | 'screenshot' | 'handwriting' | 'code';

/** How selection edges snap to text on the page. */
export type SnapMode = 'off' | 'lines' | 'blocks';
export const SNAP_MODES: readonly SnapMode[] = ['off', 'lines', 'blocks'];

/** How the recognised lines should be stitched back together. */
export type LayoutPreset = 'balanced' | 'verbatim' | 'compact';

export interface PreprocessOptions {
  /** Detect the right pipeline from image statistics (blur, DPI, contrast, polarity). */
  auto: boolean;
  /** 0 = do not touch colours, 1..4 = integer upscale factor when text is too small. */
  upscale: number;
  grayscale: boolean;
  /** Percentile contrast stretch; removes washed-out grey backgrounds. */
  contrastStretch: boolean;
  /** Unsharp mask; the main weapon against mildly blurry captures. */
  sharpen: boolean;
  /** Adaptive (local-mean) threshold - best for photos of paper and handwriting. */
  binarize: boolean;
  /** Unsharp strength override (default depends on binarize). Blur recovery uses a stronger value. */
  sharpenAmount?: number;
  /** Global Otsu threshold after sharpening - recovers soft strokes that adaptive thresholding loses. */
  globalThreshold?: boolean;
  /** Repair dark-mode captures where light text sits on a dark background. */
  invertIfNeeded: boolean;
}

export const DEFAULT_PREPROCESS: PreprocessOptions = {
  auto: true,
  upscale: 1,
  grayscale: true,
  contrastStretch: true,
  sharpen: false,
  binarize: false,
  invertIfNeeded: true,
};

/** Measured properties of the captured crop, used to pick a preprocessing route. */
export interface QualityMetrics {
  width: number;
  height: number;
  /** Variance of the Laplacian on a downscaled copy; < ~80 usually means blurry. */
  sharpnessScore: number;
  /** Rough estimate of x-height in pixels; OCR wants at least ~30px. */
  estimatedTextHeight: number;
  /** p95 - p05 of the luminance histogram; low values mean a flat, low-contrast crop. */
  contrastRange: number;
  /** Share of sampled pixels that are "ink" (darker than the local background). */
  inkRatio: number;
  /** True when the crop is light-on-dark (dark mode UI, terminal, inverted scan). */
  inverted: boolean;
  /** 0-100 heuristic verdict computed before any recognition is attempted. */
  captureQuality: number;
  /** Human readable notes about the capture, e.g. "blurry", "very small text". */
  warnings: string[];
}

export interface QualityReport extends QualityMetrics {
  /** Mean Tesseract word confidence for the accepted pass (0-100). */
  meanConfidence: number;
  /** Share of recognised words at or above 80% confidence. */
  highConfidenceRatio: number;
  /** How many recognition passes were executed. */
  passes: number;
  /** Short description of the preprocessing that produced the accepted text. */
  bestVariant: string;
  psm: string;
  /** True when the result is below the user threshold and should be reviewed. */
  needsReview: boolean;
  /** Processing time of the accepted pass in milliseconds. */
  durationMs: number;
}

export interface OCRResult {
  text: string;
  confidence: number;
  quality: QualityReport;
  /** data:image/png URL of the exact bitmap that produced `text`. */
  previewDataUrl?: string;
  /** Number of regions combined into this result (multi-area capture); absent for single reads. */
  areaCount?: number;
  /**
   * Confidence (0-100) per whitespace-separated word of `text`, in reading
   * order; -1 marks an unknown value. Used to highlight low-confidence words.
   */
  wordConfidences?: number[];
  /** Engine load time (ms) when this read had to load the OCR engine first (cold read). */
  engineLoadMs?: number;
  /** First-ever engine load time (ms) measured in this engine session, when known. */
  engineFirstLoadMs?: number;
}

/** Per-recognition knobs forwarded from the settings page. */
export interface RecognitionPrefs {
  language: string;
  documentProfile: DocumentProfile;
  layoutPreset: LayoutPreset;
  confidenceThreshold: number;
  preserveInterwordSpaces: boolean;
  preprocess: PreprocessOptions;
  /** Start reading as soon as a new selection is released. */
  autoRead: boolean;
  /** Put the result on the clipboard as soon as it is ready. */
  autoCopy: boolean;
  /** Interface language: 'auto' follows the browser, otherwise en / de / hi (extensible). */
  uiLanguage: UiLanguagePref;
  /** Snap selection edges to text lines or text blocks on the page. */
  snapMode: SnapMode;
  /** Re-open the overlay with the last selection made on this page. */
  rememberSelection: boolean;
  /** Show the magnifier loupe while dragging or resizing. */
  showMagnifier: boolean;
  /** Explicit opt-in for online translation (off by default; nothing is sent unless enabled and requested). */
  translationOptIn: boolean;
  /** Overlay/result-card theme: light, dark, or follow the page brightness. */
  overlayTheme: OverlayTheme;
  /** Accent colour id (see ACCENTS in appearance.ts). */
  accentColor: string;
  /** Compact result-card layout: auto on small windows, always, or off. */
  compactCard: CompactMode;
  /** Keep a short local-only history of reads (off by default). */
  historyEnabled: boolean;
  /** Per-site overrides (auto-copy, hide overlay). */
  siteRules: SiteRule[];
}

export const DEFAULT_PREFS: RecognitionPrefs = {
  language: 'eng',
  documentProfile: 'auto',
  layoutPreset: 'balanced',
  confidenceThreshold: 60,
  preserveInterwordSpaces: true,
  preprocess: { ...DEFAULT_PREPROCESS },
  autoRead: true,
  autoCopy: true,
  uiLanguage: 'auto',
  snapMode: 'lines',
  rememberSelection: true,
  showMagnifier: true,
  translationOptIn: false,
  overlayTheme: 'page',
  accentColor: 'indigo',
  compactCard: 'auto',
  historyEnabled: false,
  siteRules: [],
};

const DOCUMENT_PROFILES: readonly DocumentProfile[] = ['auto', 'document', 'screenshot', 'handwriting', 'code'];
const LAYOUT_PRESETS: readonly LayoutPreset[] = ['balanced', 'verbatim', 'compact'];
const LANGUAGE_CODE = /^[a-z]{3}(_[a-z]{3})?$/;

/**
 * Merge stored or incoming settings with defaults, rejecting anything malformed.
 * Settings come from storage and messages, so a corrupt or hand-edited value
 * must fall back to a safe default instead of breaking recognition.
 */
export function normalizePrefs(input?: Partial<RecognitionPrefs> | null): RecognitionPrefs {
  const prefs: Partial<RecognitionPrefs> = input ?? {};
  const pick = <T>(value: unknown, allowed: readonly T[], fallback: T): T =>
    (allowed as readonly unknown[]).includes(value) ? (value as T) : fallback;
  const bool = (value: unknown, fallback: boolean): boolean => (typeof value === 'boolean' ? value : fallback);
  const threshold = typeof prefs.confidenceThreshold === 'number' ? prefs.confidenceThreshold : Number.NaN;

  const rawPre: Partial<PreprocessOptions> =
    prefs.preprocess && typeof prefs.preprocess === 'object' ? prefs.preprocess : {};
  const preprocess: PreprocessOptions = { ...DEFAULT_PREPROCESS };
  for (const key of Object.keys(DEFAULT_PREPROCESS) as Array<keyof PreprocessOptions>) {
    if (typeof rawPre[key] === typeof DEFAULT_PREPROCESS[key]) {
      (preprocess as unknown as Record<string, unknown>)[key] = rawPre[key];
    }
  }
  if (typeof rawPre.sharpenAmount === 'number' && Number.isFinite(rawPre.sharpenAmount)) {
    preprocess.sharpenAmount = rawPre.sharpenAmount;
  }

  return {
    language: typeof prefs.language === 'string' && LANGUAGE_CODE.test(prefs.language) ? prefs.language : DEFAULT_PREFS.language,
    documentProfile: pick(prefs.documentProfile, DOCUMENT_PROFILES, DEFAULT_PREFS.documentProfile),
    layoutPreset: pick(prefs.layoutPreset, LAYOUT_PRESETS, DEFAULT_PREFS.layoutPreset),
    confidenceThreshold: Number.isFinite(threshold)
      ? Math.min(100, Math.max(0, Math.round(threshold)))
      : DEFAULT_PREFS.confidenceThreshold,
    preserveInterwordSpaces: bool(prefs.preserveInterwordSpaces, DEFAULT_PREFS.preserveInterwordSpaces),
    autoRead: bool(prefs.autoRead, DEFAULT_PREFS.autoRead),
    autoCopy: bool(prefs.autoCopy, DEFAULT_PREFS.autoCopy),
    uiLanguage: pick(prefs.uiLanguage, UI_LANGUAGE_PREFS, DEFAULT_PREFS.uiLanguage),
    snapMode: pick(prefs.snapMode, SNAP_MODES, DEFAULT_PREFS.snapMode),
    rememberSelection: bool(prefs.rememberSelection, DEFAULT_PREFS.rememberSelection),
    showMagnifier: bool(prefs.showMagnifier, DEFAULT_PREFS.showMagnifier),
    translationOptIn: bool(prefs.translationOptIn, DEFAULT_PREFS.translationOptIn),
    overlayTheme: pick(prefs.overlayTheme, OVERLAY_THEMES, DEFAULT_PREFS.overlayTheme),
    accentColor: pick(prefs.accentColor, ACCENT_IDS, DEFAULT_PREFS.accentColor),
    compactCard: pick(prefs.compactCard, COMPACT_MODES, DEFAULT_PREFS.compactCard),
    historyEnabled: bool(prefs.historyEnabled, DEFAULT_PREFS.historyEnabled),
    siteRules: normalizeSiteRules(prefs.siteRules),
    preprocess,
  };
}

/** A single recognised line, kept in reading order. */
export interface LineNode {
  text: string;
  confidence: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  blockIdx: number;
  parIdx: number;
  /** Median font size in points as reported by Tesseract; 0 when unavailable. */
  fontSize: number;
  /** True when every word on the line sits at least ~85% of the max x-height. */
  boldish: boolean;
}
