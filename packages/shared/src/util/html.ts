// Escaping and URL sanitization used by every renderer. Hot path: keep allocation-free when nothing to escape.

const HTML_ESCAPE_TEST = /[&<>"']/;
const HTML_ESCAPE_RE = /[&<>"']/g;
const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Escape text for HTML body and attribute contexts (attributes must be double-quoted). */
export function escapeHtml(s: string): string {
  if (!HTML_ESCAPE_TEST.test(s)) return s;
  return s.replace(HTML_ESCAPE_RE, (c) => HTML_ESCAPES[c]!);
}

const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL_AND_SPACE = /[\u0000- \u007f-\u009f]/g;

/**
 * Returns a safe URL or null. Allows http(s), mailto, tel, and relative URLs ("/x", "#x", "?x", "x/y").
 * Rejects javascript:, data:, vbscript:, and protocol-relative "//host" (ambiguous; must be absolute).
 */
export function sanitizeUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > 2048) return null;
  const c0 = trimmed.charCodeAt(0);
  // "/" (but not "//"), "#", "?" → relative
  if (c0 === 47 /* / */) return trimmed.charCodeAt(1) === 47 ? null : trimmed;
  if (c0 === 35 /* # */ || c0 === 63 /* ? */) return trimmed;
  const compact = trimmed.replace(CONTROL_AND_SPACE, '');
  const colon = compact.indexOf(':');
  const firstDelim = compact.search(/[/?#]/);
  if (colon === -1 || (firstDelim !== -1 && firstDelim < colon)) return trimmed; // relative path like "a/b"
  const proto = compact.slice(0, colon + 1).toLowerCase();
  return SAFE_PROTOCOLS.has(proto) ? trimmed : null;
}

/** URL-safe slug, ASCII-folded, max 200 chars. */
export function slugify(input: string, max = 200): string {
  const s = input
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return s.length > max ? s.slice(0, max).replace(/-+$/, '') : s;
}

/** YouTube / Vimeo URL → walker embed attrs. */
export function parseVideoUrl(raw: string): { provider: 'youtube' | 'vimeo'; id: string } | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^www\.|^m\./, '');
  if (host === 'youtu.be') {
    const id = u.pathname.slice(1);
    return /^[\w-]{11}$/.test(id) ? { provider: 'youtube', id } : null;
  }
  if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    const id = u.searchParams.get('v') ?? u.pathname.match(/^\/(?:embed|shorts|live)\/([\w-]{11})/)?.[1];
    return id && /^[\w-]{11}$/.test(id) ? { provider: 'youtube', id } : null;
  }
  if (host === 'vimeo.com' || host === 'player.vimeo.com') {
    const id = u.pathname.match(/(\d{5,12})/)?.[1];
    return id ? { provider: 'vimeo', id } : null;
  }
  return null;
}
