/**
 * Page language. A post normally says its own (`locale`), but a page made at /es, or anything below it,
 * is Spanish even when nobody set that field: search engines and screen readers read <html lang>.
 */

/** Codes that are not also common English words or likely slugs ("it", "in", "no", "so", "to", "id"… are left out). */
const PATH_LANGS = new Set(
  'ar bg bn ca cs da de el en es et eu fa fi fil fr gl gu ha he hi hr hu ja jv kn ko lt lv ml mr ms nl pa pl pt ro ru sk sl sr sv sw ta te th tl tr uk ur uz vi zh zu'.split(
    ' ',
  ),
);
const RTL = new Set(['ar', 'fa', 'he', 'ur', 'ps', 'sd', 'ug', 'yi', 'dv', 'ckb', 'ks']);

const base = (locale: string) => locale.split('-', 1)[0]!.toLowerCase();

/** "pt-br" → "pt-BR"; "zh-hans" → "zh-Hans". */
export function canonicalLocale(raw: string): string {
  return raw
    .split('-')
    .map((p, i) =>
      i === 0
        ? p.toLowerCase()
        : p.length === 2
          ? p.toUpperCase()
          : p.length === 4
            ? p[0]!.toUpperCase() + p.slice(1).toLowerCase()
            : p,
    )
    .join('-');
}

/** The language a path announces ("/es", "/pt-br/precios"), or null. */
export function localeFromPath(path: string): string | null {
  const m = /^\/([a-z]{2,3})(?:-([a-z]{2}|[a-z]{4}))?(?:\/|$)/i.exec(path);
  if (!m || !PATH_LANGS.has(m[1]!.toLowerCase())) return null;
  return canonicalLocale(m[2] ? `${m[1]}-${m[2]}` : m[1]!);
}

/** The language of a page: its own setting, else what its address says, else the site's. */
export function pageLocale(own: string | null | undefined, path: string, site: string): string {
  if (own) return own;
  const p = localeFromPath(path);
  // "/en/…" on an en-US site is still the site's language.
  return p && base(p) !== base(site) ? p : site;
}

export const isRtl = (locale: string): boolean => RTL.has(base(locale));

/** A language's own name ("es" → "español"), for language switchers. */
export function localeName(locale: string): string {
  try {
    const n = new Intl.DisplayNames([locale], { type: 'language' }).of(locale);
    return n ? n[0]!.toLocaleUpperCase(locale) + n.slice(1) : locale;
  } catch {
    return locale;
  }
}
