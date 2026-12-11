/**
 * Sitemap XML (sitemaps.org 0.9 + Google image extension). Pure string builders: the documents
 * renderer feeds them rows, and tests/scripts/seo.test.ts validates their output against the XSDs.
 */

export interface SitemapUrl {
  loc: string;
  lastmod?: number | null;
  images?: string[];
}

export interface SitemapRef {
  loc: string;
  lastmod?: number | null;
}

const NS = 'http://www.sitemaps.org/schemas/sitemap/0.9';
const NS_IMAGE = 'http://www.google.com/schemas/sitemap-image/1.1';
/** Google reads up to 1,000 images per URL; a post rarely needs more than a few. */
const MAX_IMAGES = 20;

export function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** W3C datetime in UTC, seconds precision (what both XSD and search engines accept). */
export function w3cDate(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, '+00:00');
}

/**
 * Location values must be absolute, already percent-encoded URLs (RFC 3986), at most 2,048 chars.
 * Paths are stored decoded, so they are encoded here segment by segment.
 */
export function absoluteLoc(origin: string, pathOrUrl: string): string {
  if (/^https?:\/\//i.test(pathOrUrl)) return encodeURI(decodeURI(pathOrUrl));
  return (
    origin +
    pathOrUrl
      .split('/')
      .map((s) => encodeURIComponent(s))
      .join('/')
  );
}

export function urlsetXml(urls: SitemapUrl[], withImages: boolean): string {
  const hasImages = withImages && urls.some((u) => u.images?.length);
  let out = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="${NS}"${hasImages ? ` xmlns:image="${NS_IMAGE}"` : ''}>\n`;
  for (const u of urls) {
    if (u.loc.length > 2048) continue;
    out += `<url><loc>${xmlEscape(u.loc)}</loc>`;
    if (u.lastmod) out += `<lastmod>${w3cDate(u.lastmod)}</lastmod>`;
    if (hasImages && u.images) {
      const seen = new Set<string>();
      for (const img of u.images) {
        if (seen.size >= MAX_IMAGES || seen.has(img) || img.length > 2048) continue;
        seen.add(img);
        out += `<image:image><image:loc>${xmlEscape(img)}</image:loc></image:image>`;
      }
    }
    out += '</url>\n';
  }
  return `${out}</urlset>\n`;
}

export function sitemapIndexXml(refs: SitemapRef[]): string {
  let out = `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="${NS}">\n`;
  for (const r of refs) {
    out += `<sitemap><loc>${xmlEscape(r.loc)}</loc>`;
    if (r.lastmod) out += `<lastmod>${w3cDate(r.lastmod)}</lastmod>`;
    out += '</sitemap>\n';
  }
  return `${out}</sitemapindex>\n`;
}

/** Sitemap file names: /sitemap-<type>-<n>.xml, /sitemap-tax-<taxonomy>-<n>.xml, /sitemap-authors.xml. */
export type SitemapFile =
  | { kind: 'index' }
  | { kind: 'type'; name: string; chunk: number }
  | { kind: 'tax'; name: string; chunk: number }
  | { kind: 'authors' };

export function parseSitemapPath(path: string): SitemapFile | null {
  if (path === '/sitemap.xml' || path === '/sitemap_index.xml') return { kind: 'index' };
  if (path === '/sitemap-authors.xml') return { kind: 'authors' };
  const t = /^\/sitemap-tax-([a-z][a-z0-9_]{0,31})-([1-9]\d{0,4})\.xml$/.exec(path);
  if (t) return { kind: 'tax', name: t[1]!, chunk: Number(t[2]) };
  const p = /^\/sitemap-([a-z][a-z0-9_]{0,31})-([1-9]\d{0,4})\.xml$/.exec(path);
  if (p) return { kind: 'type', name: p[1]!, chunk: Number(p[2]) };
  return null;
}

export const sitemapPath = (f: SitemapFile): string =>
  f.kind === 'index'
    ? '/sitemap.xml'
    : f.kind === 'authors'
      ? '/sitemap-authors.xml'
      : f.kind === 'tax'
        ? `/sitemap-tax-${f.name}-${f.chunk}.xml`
        : `/sitemap-${f.name}-${f.chunk}.xml`;
