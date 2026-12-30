/**
 * Appearance options shared by the settings page and the overlay:
 * overlay theme, result-card compactness and accent colours.
 */

/** Overlay/result-card theme. 'page' follows the brightness of the page being read. */
export type OverlayTheme = 'page' | 'light' | 'dark';
export const OVERLAY_THEMES: readonly OverlayTheme[] = ['page', 'light', 'dark'];

/** When the result card switches to its compact layout. */
export type CompactMode = 'auto' | 'always' | 'off';
export const COMPACT_MODES: readonly CompactMode[] = ['auto', 'always', 'off'];

export interface AccentOption {
  id: string;
  /** Primary accent colour. */
  color: string;
  /** Pressed/hover shade. */
  strong: string;
}

/** Accent colour choices. Add an entry here (and its label key in the catalogs) to extend. */
export const ACCENTS: readonly AccentOption[] = [
  { id: 'indigo', color: '#5b5cf0', strong: '#4a4bd6' },
  { id: 'blue', color: '#2563eb', strong: '#1d4ed8' },
  { id: 'teal', color: '#0d9488', strong: '#0f766e' },
  { id: 'green', color: '#16a34a', strong: '#15803d' },
  { id: 'orange', color: '#ea580c', strong: '#c2410c' },
  { id: 'rose', color: '#e11d48', strong: '#be123c' },
  { id: 'violet', color: '#7c3aed', strong: '#6d28d9' },
];

export const ACCENT_IDS: readonly string[] = ACCENTS.map((accent) => accent.id);

export function accentOption(id: string | null | undefined): AccentOption {
  return ACCENTS.find((accent) => accent.id === id) ?? ACCENTS[0];
}

/** Label key for an accent id, e.g. 'settings.accent.rose'. */
export function accentLabelKey(id: string): string {
  return `settings.accent.${accentOption(id).id}`;
}
