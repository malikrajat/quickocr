/**
 * Per-site rules.
 *
 * A rule targets a hostname (subdomains match too) and either overrides the
 * auto-copy behaviour or hides the overlay entirely on that site.
 */

export type SiteRuleMode = 'autoCopy' | 'noAutoCopy' | 'disabled';

export const SITE_RULE_MODES: readonly SiteRuleMode[] = ['autoCopy', 'noAutoCopy', 'disabled'];

export interface SiteRule {
  /** Lower-case hostname without a leading "www." and without port or path. */
  host: string;
  mode: SiteRuleMode;
}

const MAX_RULES = 100;

/**
 * Turn what the user typed (a bare host, "www.example.com/path" or a full URL)
 * into a normalised hostname, or null when it cannot be a hostname.
 */
export function normalizeHostname(input: string): string | null {
  let value = String(input ?? '').trim().toLowerCase();
  if (!value) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(value)) {
    try {
      value = new URL(value).hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  value = value.replace(/^\/+|\/+$/g, '');
  const slash = value.indexOf('/');
  if (slash >= 0) value = value.slice(0, slash);
  const colon = value.indexOf(':');
  if (colon >= 0) value = value.slice(0, colon);
  if (value.startsWith('www.')) value = value.slice(4);
  if (!value || value.length > 253) return null;
  // Hostnames (including single-label hosts like "localhost" and IPv4 addresses).
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(value)) {
    return null;
  }
  return value;
}

/** Validate and deduplicate stored/incoming rules (first rule for a host wins). */
export function normalizeSiteRules(input: unknown): SiteRule[] {
  if (!Array.isArray(input)) return [];
  const rules: SiteRule[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as { host?: unknown; mode?: unknown };
    const host = typeof raw.host === 'string' ? normalizeHostname(raw.host) : null;
    const mode =
      typeof raw.mode === 'string' && (SITE_RULE_MODES as readonly string[]).includes(raw.mode)
        ? (raw.mode as SiteRuleMode)
        : null;
    if (!host || !mode || seen.has(host)) continue;
    seen.add(host);
    rules.push({ host, mode });
    if (rules.length >= MAX_RULES) break;
  }
  return rules;
}

/**
 * Find the rule that applies to a hostname. A rule matches the exact host or
 * any subdomain of it; the most specific (longest) matching host wins.
 */
export function findSiteRule(hostname: string, rules: readonly SiteRule[] | null | undefined): SiteRule | null {
  if (!rules || !rules.length) return null;
  let host = String(hostname ?? '').trim().toLowerCase();
  if (host.startsWith('www.')) host = host.slice(4);
  if (!host) return null;
  let best: SiteRule | null = null;
  for (const rule of rules) {
    if (host === rule.host || host.endsWith(`.${rule.host}`)) {
      if (!best || rule.host.length > best.host.length) best = rule;
    }
  }
  return best;
}

/** Apply a site rule to the base capture settings. */
export function siteBehaviour(
  rule: SiteRule | null,
  base: { autoCopy: boolean; disabled?: boolean },
): { autoCopy: boolean; disabled: boolean } {
  if (!rule) return { autoCopy: base.autoCopy, disabled: false };
  if (rule.mode === 'disabled') return { autoCopy: base.autoCopy, disabled: true };
  if (rule.mode === 'autoCopy') return { autoCopy: true, disabled: false };
  return { autoCopy: false, disabled: false };
}
