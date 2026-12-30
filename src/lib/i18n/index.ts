/**
 * Minimal, dependency-free UI localization.
 *
 * The extension UI is translated in-house instead of using chrome.i18n for
 * messages because chrome.i18n can only follow the browser's UI language; the
 * settings page lets the user pick the interface language independently and
 * switch instantly.
 *
 * Adding a language:
 *   1. create `./<code>.ts` mirroring `en.ts`
 *   2. add the code to `SUPPORTED_UI_LANGUAGES`, `CATALOGS` and
 *      `UI_LANGUAGE_CHOICES` below
 *   3. (optional) add `_locales/<code>/messages.json` for the manifest strings
 *      shown by Chrome itself
 */

import { en, type MessageKey } from './en';
import { de } from './de';
import { hi } from './hi';

export type { MessageKey };

/** UI languages that ship with the extension, in menu order. */
export const SUPPORTED_UI_LANGUAGES = ['en', 'de', 'hi'] as const;
export type UiLanguageCode = (typeof SUPPORTED_UI_LANGUAGES)[number];

/** Stored preference: a concrete language or 'auto' (follow the browser). */
export const UI_LANGUAGE_PREFS = ['auto', ...SUPPORTED_UI_LANGUAGES] as const;
export type UiLanguagePref = (typeof UI_LANGUAGE_PREFS)[number];

const CATALOGS: Record<UiLanguageCode, Record<MessageKey, string>> = { en, de, hi };

export interface UiLanguageChoice {
  code: UiLanguageCode;
  /** Name written in the language itself, e.g. "Deutsch", "हिन्दी". */
  nativeName: string;
  englishName: string;
}

export const UI_LANGUAGE_CHOICES: readonly UiLanguageChoice[] = [
  { code: 'en', nativeName: 'English', englishName: 'English' },
  { code: 'de', nativeName: 'Deutsch', englishName: 'German' },
  { code: 'hi', nativeName: 'हिन्दी', englishName: 'Hindi' },
];

export type TranslateParams = Record<string, string | number>;
export type Translator = (key: MessageKey, params?: TranslateParams) => string;

export function isUiLanguagePref(value: unknown): value is UiLanguagePref {
  return typeof value === 'string' && (UI_LANGUAGE_PREFS as readonly string[]).includes(value);
}

export function isUiLanguageCode(value: unknown): value is UiLanguageCode {
  return typeof value === 'string' && (SUPPORTED_UI_LANGUAGES as readonly string[]).includes(value);
}

/** Best-effort browser UI language, safe in pages, content scripts and workers. */
export function browserUiLanguage(): string {
  try {
    if (typeof chrome !== 'undefined' && chrome.i18n?.getUILanguage) {
      const fromChrome = chrome.i18n.getUILanguage();
      if (fromChrome) return fromChrome;
    }
  } catch {
    /* chrome.i18n is unavailable in some contexts */
  }
  try {
    if (typeof navigator !== 'undefined' && navigator.language) return navigator.language;
  } catch {
    /* ignore */
  }
  return 'en';
}

/**
 * Turn the stored preference into a shipped language code.
 * 'auto' (or an unknown code) picks the browser language and falls back to English.
 */
export function resolveUiLanguage(pref?: UiLanguagePref | null, browserLanguage?: string): UiLanguageCode {
  if (pref && pref !== 'auto' && isUiLanguageCode(pref)) return pref;
  const raw = (browserLanguage || browserUiLanguage()).toLowerCase();
  const base = raw.split(/[-_]/)[0];
  return isUiLanguageCode(base) ? base : 'en';
}

/** Translate one key, interpolating `{name}` placeholders. Missing keys fall back to English. */
export function translate(lang: UiLanguageCode, key: MessageKey, params?: TranslateParams): string {
  const catalog = CATALOGS[lang] ?? en;
  const template = catalog[key] ?? en[key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
  );
}

export interface TranslatorBundle {
  lang: UiLanguageCode;
  t: Translator;
}

/** Build a bound translator for the stored preference ('auto' resolves against the browser). */
export function createTranslator(pref?: UiLanguagePref | null, browserLanguage?: string): TranslatorBundle {
  const lang = resolveUiLanguage(pref, browserLanguage);
  return { lang, t: (key, params) => translate(lang, key, params) };
}
