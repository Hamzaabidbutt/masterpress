/** Response helpers for public pages: hashes for CSP/ETag, security headers, keys. */
import type { Env } from '../env';

const hashCache = new Map<string, string>();

/** base64 SHA-256 (for CSP 'sha256-…'). Inline CSS repeats across pages, so results are memoized. */
export async function sha256b64(s: string): Promise<string> {
  const hit = hashCache.get(s);
  if (hit) return hit;
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  let bin = '';
  for (const b of d) bin += String.fromCharCode(b);
  const out = btoa(bin);
  if (hashCache.size > 500) hashCache.clear();
  hashCache.set(s, out);
  return out;
}

export async function strongEtag(body: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)));
  return `"${[...d.subarray(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('')}"`;
}

/**
 * Public CSP: no script except the (hashed) speculation-rules JSON, the one inline style hashed, forms
 * only to self, no framing, no plugins, no base tag tricks.
 */
export function cspFor(env: Pick<Env, 'ENVIRONMENT'>, styleHash: string, specHash: string | null): string {
  const d = [
    "default-src 'none'",
    `style-src 'self' 'sha256-${styleHash}'`,
    "img-src 'self' https: data:",
    "font-src 'self' https: data:", // fonts named in the site's own CSS
    // No page script can run (script-src is hash-only), so this only lets audit tools such as Lighthouse
    // fetch /robots.txt from the page's context.
    "connect-src 'self'",
    specHash ? `script-src 'sha256-${specHash}'` : "script-src 'none'",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "manifest-src 'self'",
  ];
  if (env.ENVIRONMENT === 'production') d.push('upgrade-insecure-requests');
  return d.join('; ');
}

/**
 * Policy of a site whose admin added scripts (analytics, ads, embeds). Ad and tag scripts load more
 * scripts from hosts nobody can list in advance, so any https source is allowed. The admin app is not
 * affected: it lives on its own host with its own policy and host-only cookies.
 */
export function openCsp(env: Pick<Env, 'ENVIRONMENT'>): string {
  const d = [
    "default-src 'self' https: data: blob:",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' https: blob:",
    "style-src 'self' 'unsafe-inline' https:",
    "img-src 'self' https: data: blob:",
    "font-src 'self' https: data:",
    "connect-src 'self' https: wss: data: blob:",
    'frame-src https: data: blob:',
    "worker-src 'self' blob:",
    "object-src 'none'",
    "form-action 'self' https:",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ];
  if (env.ENVIRONMENT === 'production') d.push('upgrade-insecure-requests');
  return d.join('; ');
}

/** Policy for responses that are not pages (feeds, sitemaps, text files): opened directly, they are inert. */
export const INERT_CSP = "default-src 'none'; frame-ancestors 'none'; sandbox";

export function securityHeaders(h: Headers, env: Pick<Env, 'ENVIRONMENT'>): void {
  h.set('x-content-type-options', 'nosniff');
  h.set('referrer-policy', 'strict-origin-when-cross-origin');
  h.set('permissions-policy', 'camera=(), microphone=(), geolocation=(), interest-cohort=()');
  h.set('cross-origin-opener-policy', 'same-origin');
  if (env.ENVIRONMENT === 'production')
    h.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
}

/** Stored copy location. "/" → sites/1/html/index.html, "/a/b" → sites/1/html/a/b/index.html */
export const htmlKey = (siteId: number, path: string) =>
  `sites/${siteId}/html${path === '/' ? '' : path}/index.html`;

/**
 * Canonical request path: percent-decoded, no duplicate or trailing slashes. Returns null for paths
 * that can't be a page (bad encoding, control characters, dot segments).
 */
export function canonicalPath(raw: string): string | null {
  let p: string;
  try {
    p = decodeURIComponent(raw);
  } catch {
    return null;
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
  if (p.length > 1024 || /[\u0000-\u001f\u007f\\]/.test(p)) return null;
  const segs = p.split('/').filter(Boolean);
  if (segs.some((s) => s === '.' || s === '..')) return null;
  return `/${segs.join('/')}`;
}

/** Search queries are normalized so trivially different spellings share one cache entry. */
export function normalizeQuery(q: string | null): string {
  return (q ?? '').trim().replace(/\s+/g, ' ').slice(0, 200);
}

/** Deepest search results page (20 per page): past this, refine the words. */
export const MAX_SEARCH_PAGE = 25;

export interface SearchQuery {
  q: string;
  /** Content type filter (validated against the site's searchable types at render time). */
  type: string | null;
  page: number;
}

/** `?q=…&type=…&page=…`, normalized; unknown or malformed values fall back to the defaults. */
export function parseSearch(params: URLSearchParams): SearchQuery {
  const type = params.get('type');
  const page = Number(params.get('page') ?? 1);
  return {
    q: normalizeQuery(params.get('q')),
    type: type && /^[a-z][a-z0-9_-]{0,39}$/.test(type) ? type : null,
    page: Number.isInteger(page) && page >= 1 && page <= MAX_SEARCH_PAGE ? page : 1,
  };
}

/** Canonical query string for a search (cache key and paging links). */
export function searchQueryString(s: Pick<SearchQuery, 'q' | 'type'>, page = 1): string {
  const out = new URLSearchParams();
  if (s.q) out.set('q', s.q);
  if (s.type) out.set('type', s.type);
  if (page > 1) out.set('page', String(page));
  return out.toString();
}
