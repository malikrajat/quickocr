/**
 * Text-recognition language catalogue.
 *
 * English, German and Hindi ship inside the extension (see post-build.js, which
 * must list the same bundled codes). Every other language is downloaded once
 * from the pinned tessdata source and then cached locally. Extend the list by
 * adding an entry here - the settings page builds its menu from this array.
 */

import type { UiLanguageCode } from './i18n';

export interface OcrLanguage {
  /** Tesseract traineddata code. */
  code: string;
  englishName: string;
  /** BCP 47 tag used for localized display names via Intl.DisplayNames. */
  tag: string;
}

/** Language models bundled in dist/tesseract/lang-data (must match scripts/post-build.js). */
export const BUNDLED_LANGUAGES: readonly string[] = ['eng', 'deu', 'hin'];

/** Built-in languages first (English, German, Hindi), then the downloadable ones. */
export const OCR_LANGUAGES: readonly OcrLanguage[] = [
  { code: 'eng', englishName: 'English', tag: 'en' },
  { code: 'deu', englishName: 'German', tag: 'de' },
  { code: 'hin', englishName: 'Hindi', tag: 'hi' },
  { code: 'spa', englishName: 'Spanish', tag: 'es' },
  { code: 'fra', englishName: 'French', tag: 'fr' },
  { code: 'ita', englishName: 'Italian', tag: 'it' },
  { code: 'por', englishName: 'Portuguese', tag: 'pt' },
  { code: 'nld', englishName: 'Dutch', tag: 'nl' },
  { code: 'rus', englishName: 'Russian', tag: 'ru' },
  { code: 'ukr', englishName: 'Ukrainian', tag: 'uk' },
  { code: 'tur', englishName: 'Turkish', tag: 'tr' },
  { code: 'pol', englishName: 'Polish', tag: 'pl' },
  { code: 'swe', englishName: 'Swedish', tag: 'sv' },
  { code: 'ara', englishName: 'Arabic', tag: 'ar' },
  { code: 'chi_sim', englishName: 'Chinese (Simplified)', tag: 'zh-Hans' },
  { code: 'chi_tra', englishName: 'Chinese (Traditional)', tag: 'zh-Hant' },
  { code: 'jpn', englishName: 'Japanese', tag: 'ja' },
  { code: 'kor', englishName: 'Korean', tag: 'ko' },
];

export function ocrLanguageEntry(code: string): OcrLanguage | undefined {
  return OCR_LANGUAGES.find((language) => language.code === code);
}

export function isBundledLanguage(code: string): boolean {
  return BUNDLED_LANGUAGES.includes(code);
}

/**
 * Display name of a recognition language in the given UI language, e.g.
 * "German" / "Deutsch" / "जर्मन". Falls back to the English name, then the raw code.
 */
export function ocrLanguageName(code: string, uiLang: UiLanguageCode): string {
  const entry = ocrLanguageEntry(code);
  const fallback = entry?.englishName ?? code;
  if (!entry) return fallback;
  try {
    const display = new Intl.DisplayNames([uiLang], { type: 'language' });
    return display.of(entry.tag) ?? fallback;
  } catch {
    return fallback;
  }
}
