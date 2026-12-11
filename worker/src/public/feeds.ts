/**
 * Syndication feeds: RSS 2.0, Atom 1.0 (RFC 4287) and JSON Feed 1.1 for the site, each term, each
 * author and each post-type archive. Pure builders; the document pipeline (seo/documents.ts) loads
 * the rows and caches the output like any page.
 *
 *   /feed            /feed/atom            /feed/json
 *   /category/x/feed /category/x/feed/atom /category/x/feed/json   (any term path)
 *   /author/x/feed   …                                             (author archives)
 *   /<archive>/feed  …                                             (post-type archives)
 */
import { w3cDate, xmlEscape } from '../seo/sitemap';

export type FeedFormat = 'rss' | 'atom' | 'json';

export const FEED_TYPES: Record<FeedFormat, string> = {
  rss: 'application/rss+xml; charset=utf-8',
  atom: 'application/atom+xml; charset=utf-8',
  json: 'application/feed+json; charset=utf-8',
};

/** `/x/feed[/atom|/json]` → base path ('' for the site feed) and format. */
export function parseFeedPath(path: string): { base: string; format: FeedFormat } | null {
  const m = /^((?:\/[^/]+)*)\/feed(?:\/(atom|json))?$/.exec(path);
  if (!m) return null;
  return { base: m[1] ?? '', format: (m[2] as FeedFormat | undefined) ?? 'rss' };
}

export const feedPath = (base: string, format: FeedFormat) =>
  `${base}/feed${format === 'rss' ? '' : `/${format}`}`;

export interface FeedItem {
  id: number;
  title: string;
  url: string;
  /** Plain-text summary (excerpt or opening text). */
  summary: string;
  /** Full HTML with absolute URLs, or null for summary-only feeds. */
  html: string | null;
  published: number;
  updated: number;
  author: { name: string; url: string | null } | null;
  categories: string[];
  image: string | null;
}

export interface FeedMeta {
  title: string;
  description: string;
  /** The HTML page this feed mirrors. */
  link: string;
  /** This feed's own URL. */
  self: string;
  /** BCP 47, e.g. "en-US". */
  lang: string;
  updated: number;
  /** Alternate-format URLs of the same feed. */
  alternates: Partial<Record<FeedFormat, string>>;
}

const GENERATOR = 'masterPress';

/** RFC 822 date as RSS requires ("Thu, 11 Dec 2026 05:45:00 GMT", a valid RFC 1123/822 form). */
export const rfc822 = (ts: number) => new Date(ts * 1000).toUTCString();

/** CDATA section that survives a literal "]]>" inside the content. */
const cdata = (s: string) => `<![CDATA[${s.replace(/]]>/g, ']]]]><![CDATA[>')}]]>`;

/** XML 1.0 forbids most C0 control characters even when escaped. */
const xmlSafe = (s: string) =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping the characters XML forbids
  s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '');

const esc = (s: string) => xmlEscape(xmlSafe(s));

export function rssXml(meta: FeedMeta, items: FeedItem[]): string {
  let out =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">\n' +
    '<channel>\n' +
    `<title>${esc(meta.title)}</title>\n` +
    `<link>${esc(meta.link)}</link>\n` +
    `<description>${esc(meta.description || meta.title)}</description>\n` +
    `<language>${esc(meta.lang.toLowerCase())}</language>\n` +
    `<lastBuildDate>${rfc822(meta.updated)}</lastBuildDate>\n` +
    `<generator>${GENERATOR}</generator>\n` +
    `<atom:link href="${esc(meta.self)}" rel="self" type="application/rss+xml"/>\n`;
  for (const i of items) {
    out +=
      '<item>\n' +
      `<title>${esc(i.title || i.url)}</title>\n` +
      `<link>${esc(i.url)}</link>\n` +
      `<guid isPermaLink="true">${esc(i.url)}</guid>\n` +
      `<pubDate>${rfc822(i.published)}</pubDate>\n` +
      (i.author ? `<dc:creator>${esc(i.author.name)}</dc:creator>\n` : '') +
      i.categories.map((c) => `<category>${esc(c)}</category>\n`).join('') +
      `<description>${esc(i.summary)}</description>\n` +
      (i.html ? `<content:encoded>${cdata(xmlSafe(i.html))}</content:encoded>\n` : '') +
      '</item>\n';
  }
  return `${out}</channel>\n</rss>\n`;
}

export function atomXml(meta: FeedMeta, items: FeedItem[]): string {
  let out =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    `<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="${esc(meta.lang)}">\n` +
    `<id>${esc(meta.self)}</id>\n` +
    `<title type="text">${esc(meta.title)}</title>\n` +
    (meta.description ? `<subtitle type="text">${esc(meta.description)}</subtitle>\n` : '') +
    `<updated>${w3cDate(meta.updated)}</updated>\n` +
    `<link rel="self" type="application/atom+xml" href="${esc(meta.self)}"/>\n` +
    `<link rel="alternate" type="text/html" href="${esc(meta.link)}"/>\n` +
    // A feed-level author makes every entry valid even if one lacks its own (RFC 4287 §4.1.1).
    `<author><name>${esc(meta.title)}</name></author>\n` +
    `<generator>${GENERATOR}</generator>\n`;
  for (const i of items) {
    out +=
      '<entry>\n' +
      `<id>${esc(i.url)}</id>\n` +
      `<title type="text">${esc(i.title || i.url)}</title>\n` +
      `<link rel="alternate" type="text/html" href="${esc(i.url)}"/>\n` +
      `<published>${w3cDate(i.published)}</published>\n` +
      `<updated>${w3cDate(Math.max(i.updated, i.published))}</updated>\n` +
      (i.author
        ? `<author><name>${esc(i.author.name)}</name>${i.author.url ? `<uri>${esc(i.author.url)}</uri>` : ''}</author>\n`
        : '') +
      i.categories.map((c) => `<category term="${esc(c)}"/>\n`).join('') +
      `<summary type="text">${esc(i.summary)}</summary>\n` +
      (i.html ? `<content type="html">${esc(i.html)}</content>\n` : '') +
      '</entry>\n';
  }
  return `${out}</feed>\n`;
}

export function jsonFeed(meta: FeedMeta, items: FeedItem[]): string {
  const iso = (t: number) => new Date(t * 1000).toISOString();
  return `${JSON.stringify({
    version: 'https://jsonfeed.org/version/1.1',
    title: meta.title,
    home_page_url: meta.link,
    feed_url: meta.self,
    description: meta.description || undefined,
    language: meta.lang,
    items: items.map((i) => ({
      id: i.url,
      url: i.url,
      title: i.title || undefined,
      ...(i.html ? { content_html: i.html } : { content_text: i.summary }),
      summary: i.summary || undefined,
      image: i.image ?? undefined,
      date_published: iso(i.published),
      date_modified: iso(Math.max(i.updated, i.published)),
      authors: i.author ? [{ name: i.author.name, url: i.author.url ?? undefined }] : undefined,
      tags: i.categories.length ? i.categories : undefined,
    })),
  })}\n`;
}

export function renderFeed(format: FeedFormat, meta: FeedMeta, items: FeedItem[]): string {
  return format === 'atom'
    ? atomXml(meta, items)
    : format === 'json'
      ? jsonFeed(meta, items)
      : rssXml(meta, items);
}

/**
 * Feed readers resolve nothing against the site: make root-relative URLs absolute in src, href,
 * poster and srcset attributes of rendered content.
 */
export function absolutizeHtml(html: string, origin: string): string {
  return html
    .replace(/\b(src|href|poster)="\/(?!\/)/g, `$1="${origin}/`)
    .replace(/\bsrcset="([^"]*)"/g, (_, set: string) => {
      const fixed = set
        .split(',')
        .map((part) => part.trim().replace(/^\/(?!\/)/, `${origin}/`))
        .join(', ');
      return `srcset="${fixed}"`;
    });
}
