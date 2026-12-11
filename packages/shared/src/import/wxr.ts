/**
 * WordPress eXtended RSS (WXR 1.0–1.2) reader: the channel's authors, terms and items as plain data.
 * Nothing here touches the network or a database; the importer UI decides what to send where.
 * Author e-mail addresses are read past and never kept.
 */
import { slugify } from '../util/html';
import { child, childrenNamed, childText, elements, parseXml, textOf, type XmlElement } from './xml';

export interface WxrAuthor {
  login: string;
  displayName: string;
}

export interface WxrTerm {
  taxonomy: string;
  slug: string;
  name: string;
  /** Parent term's slug (same taxonomy), or null. */
  parent: string | null;
  description: string;
  /** WordPress term id (0 when the export does not say). */
  wpId: number;
}

export interface WxrItemTerm {
  taxonomy: string;
  slug: string;
  name: string;
}

export interface WxrItem {
  wpId: number;
  type: string;
  status: string;
  title: string;
  slug: string;
  link: string;
  content: string;
  excerpt: string;
  /** Author login. */
  author: string;
  /** Unix seconds (GMT); null for never-published drafts. */
  date: number | null;
  modified: number | null;
  parentWpId: number;
  menuOrder: number;
  commentStatus: 'open' | 'closed';
  sticky: boolean;
  hasPassword: boolean;
  terms: WxrItemTerm[];
  meta: Record<string, string>;
  /** Attachments only: the file's URL. */
  attachmentUrl: string | null;
  comments: number;
}

export interface WxrData {
  version: string;
  title: string;
  link: string;
  description: string;
  language: string;
  /** The exporting blog's URL (base for its permalinks), e.g. https://example.com. */
  baseUrl: string;
  authors: WxrAuthor[];
  terms: WxrTerm[];
  items: WxrItem[];
}

export class WxrError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WxrError';
  }
}

/** "2024-03-05 10:20:30" (GMT) → unix seconds; WordPress writes 0000-00-00 for never-published. */
export function wpDate(s: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(s.trim());
  if (!m || m[1] === '0000') return null;
  const t = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

/** WordPress stores non-ASCII slugs percent-encoded. */
export function decodeSlug(s: string): string {
  let out = s.trim();
  try {
    out = decodeURIComponent(out);
  } catch {
    // keep as-is
  }
  return slugify(out);
}

function int(s: string): number {
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

export function parseWxr(xml: string): WxrData {
  const rss = parseXml(xml);
  if (rss.name !== 'rss') throw new WxrError('Not a WordPress export: the root element is not <rss>');
  const channel = child(rss, 'channel');
  if (!channel) throw new WxrError('Not a WordPress export: no <channel>');
  const version = childText(channel, 'wp:wxr_version');
  if (!version) throw new WxrError('Not a WordPress export: no <wp:wxr_version> (is this a plain RSS feed?)');

  const link = childText(channel, 'link');
  const baseUrl = (childText(channel, 'wp:base_blog_url') || link).replace(/\/+$/, '');

  const authors: WxrAuthor[] = childrenNamed(channel, 'wp:author').map((a) => ({
    login: childText(a, 'wp:author_login'),
    displayName: childText(a, 'wp:author_display_name') || childText(a, 'wp:author_login'),
  }));

  const terms: WxrTerm[] = [];
  const seen = new Set<string>();
  const addTerm = (t: WxrTerm) => {
    if (!t.slug || !t.taxonomy) return;
    const k = `${t.taxonomy}\u0000${t.slug}`;
    if (seen.has(k)) return;
    seen.add(k);
    terms.push(t);
  };
  for (const el of elements(channel)) {
    if (el.name === 'wp:category')
      addTerm({
        taxonomy: 'category',
        slug: decodeSlug(childText(el, 'wp:category_nicename')),
        name: childText(el, 'wp:cat_name'),
        parent: decodeSlug(childText(el, 'wp:category_parent')) || null,
        description: childText(el, 'wp:category_description'),
        wpId: int(childText(el, 'wp:term_id')),
      });
    else if (el.name === 'wp:tag')
      addTerm({
        taxonomy: 'post_tag',
        slug: decodeSlug(childText(el, 'wp:tag_slug')),
        name: childText(el, 'wp:tag_name'),
        parent: null,
        description: childText(el, 'wp:tag_description'),
        wpId: int(childText(el, 'wp:term_id')),
      });
    else if (el.name === 'wp:term')
      addTerm({
        taxonomy: childText(el, 'wp:term_taxonomy'),
        slug: decodeSlug(childText(el, 'wp:term_slug')),
        name: childText(el, 'wp:term_name'),
        parent: decodeSlug(childText(el, 'wp:term_parent')) || null,
        description: childText(el, 'wp:term_description'),
        wpId: int(childText(el, 'wp:term_id')),
      });
  }

  const items = childrenNamed(channel, 'item').map(readItem);
  // Terms used by items but missing from the channel header (older exports) still get created.
  for (const it of items)
    for (const t of it.terms)
      addTerm({ taxonomy: t.taxonomy, slug: t.slug, name: t.name, parent: null, description: '', wpId: 0 });

  return {
    version,
    title: childText(channel, 'title'),
    link,
    description: childText(channel, 'description'),
    language: childText(channel, 'language'),
    baseUrl,
    authors,
    terms,
    items,
  };
}

function readItem(el: XmlElement): WxrItem {
  const meta: Record<string, string> = {};
  for (const m of childrenNamed(el, 'wp:postmeta')) {
    const k = childText(m, 'wp:meta_key');
    if (k) meta[k] = textOf(child(m, 'wp:meta_value'));
  }
  const terms: WxrItemTerm[] = [];
  for (const c of childrenNamed(el, 'category')) {
    const taxonomy = c.attrs.domain;
    const slug = decodeSlug(c.attrs.nicename ?? '');
    if (taxonomy && slug) terms.push({ taxonomy, slug, name: textOf(c).trim() });
  }
  const type = childText(el, 'wp:post_type') || 'post';
  const gmt = wpDate(childText(el, 'wp:post_date_gmt'));
  // Drafts carry a 0000 GMT date; their local date is the best there is.
  const date = gmt ?? wpDate(childText(el, 'wp:post_date'));
  return {
    wpId: int(childText(el, 'wp:post_id')),
    type,
    status: childText(el, 'wp:status') || 'draft',
    title: childText(el, 'title'),
    slug: decodeSlug(childText(el, 'wp:post_name')),
    link: childText(el, 'link'),
    content: textOf(child(el, 'content:encoded')),
    excerpt: textOf(child(el, 'excerpt:encoded')),
    author: childText(el, 'dc:creator'),
    date,
    modified: wpDate(childText(el, 'wp:post_modified_gmt')) ?? date,
    parentWpId: int(childText(el, 'wp:post_parent')),
    menuOrder: Number(childText(el, 'wp:menu_order')) || 0,
    commentStatus: childText(el, 'wp:comment_status') === 'open' ? 'open' : 'closed',
    sticky: childText(el, 'wp:is_sticky') === '1',
    hasPassword: !!childText(el, 'wp:post_password'),
    terms,
    meta,
    attachmentUrl: type === 'attachment' ? childText(el, 'wp:attachment_url') || null : null,
    comments: childrenNamed(el, 'wp:comment').length,
  };
}

/**
 * File names an attachment was published under: the original plus every generated size, read from the
 * PHP-serialized `_wp_attachment_metadata` without unserializing it (only `"file"` string values).
 * Returned as URLs resolved against the attachment URL's directory.
 */
export function attachmentUrls(item: Pick<WxrItem, 'attachmentUrl' | 'meta'>): string[] {
  const url = item.attachmentUrl;
  if (!url) return [];
  const out = new Set([url]);
  const dir = url.slice(0, url.lastIndexOf('/') + 1);
  const meta = item.meta._wp_attachment_metadata ?? '';
  for (const m of meta.matchAll(/s:4:"file";s:\d+:"([^"]{1,300})"/g)) {
    const name = m[1]!.split('/').at(-1)!;
    if (/^[^\s?#]+\.[a-z0-9]{2,5}$/i.test(name)) out.add(dir + name);
  }
  return [...out];
}

/** "photo-300x200.jpg" → "photo.jpg": WordPress's resized copies point back at the original. */
export function unsizedUrl(url: string): string {
  return url
    .replace(/-\d{1,5}x\d{1,5}(\.[a-z0-9]{2,5})(?=$|[?#])/i, '$1')
    .replace(/-scaled(\.[a-z0-9]{2,5})(?=$|[?#])/i, '$1');
}
