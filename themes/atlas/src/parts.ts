/**
 * Shared building blocks: responsive images, icons, menus (no-JS dropdowns and <details> submenus),
 * search form, breadcrumbs, post meta, cards and pagination.
 */
import { attrs, cx, html, type Raw, raw } from './html';
import type { ArchiveLayout, SingleLayout } from './schema';
import type { Img, MenuNode, Paging, PostCard, TermLink } from './types';

export interface RenderState {
  path: string;
  lang: string;
  languages?: Array<{ lang: string; label: string; href: string; current: boolean }>;
  timezone: string;
  /** Set by elements that need a single shared popover rendered at the end of <body>. */
  portals: { search: boolean; drawer: boolean };
}

// ── images ────────────────────────────────────────────────────────────────────────────────

/**
 * <picture> with AVIF/WebP sources. Width and height are always set (layout shift = 0); images with
 * unknown dimensions get a 16:9 box and `object-fit: cover` from the stylesheet.
 */
export function picture(img: Img, o: { sizes: string; eager?: boolean; cls?: string }): Raw {
  const w = img.width && img.height ? img.width : 1600;
  const h = img.width && img.height ? img.height : 900;
  const tag = html`<img${attrs({
    src: img.src,
    alt: img.alt,
    width: w,
    height: h,
    class: o.cls,
    loading: o.eager ? null : 'lazy',
    fetchpriority: o.eager ? 'high' : null,
    decoding: 'async',
    sizes: img.avif || img.webp ? o.sizes : null,
  })}>`;
  if (!img.avif && !img.webp) return tag;
  return html`<picture>${img.avif && html`<source type="image/avif"${attrs({ srcset: img.avif, sizes: o.sizes })}>`}${
    img.webp && html`<source type="image/webp"${attrs({ srcset: img.webp, sizes: o.sizes })}>`
  }${tag}</picture>`;
}

// ── icons (inline SVG, decorative) ────────────────────────────────────────────────────────

const svg = (d: string) =>
  raw(
    `<svg class="icon" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false"><path d="${d}"/></svg>`,
  );
export const ICONS = {
  search: svg(
    'M10.5 4a6.5 6.5 0 0 1 5.2 10.4l4.4 4.4-1.4 1.4-4.4-4.4A6.5 6.5 0 1 1 10.5 4Zm0 2a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9Z',
  ),
  menu: svg('M3 6h18v2H3V6Zm0 5h18v2H3v-2Zm0 5h18v2H3v-2Z'),
  close: svg(
    'm6.4 5 5.6 5.6L17.6 5 19 6.4 13.4 12l5.6 5.6-1.4 1.4-5.6-5.6L6.4 19 5 17.6l5.6-5.6L5 6.4 6.4 5Z',
  ),
  chevron: svg('m7 9.5 5 5 5-5-1.4-1.4-3.6 3.6-3.6-3.6L7 9.5Z'),
};

// ── menus ─────────────────────────────────────────────────────────────────────────────────

function isCurrent(url: string, path: string): boolean {
  if (/^[a-z]+:/i.test(url)) return false;
  const u = url.split(/[?#]/, 1)[0]!.replace(/(.)\/$/, '$1') || '/';
  return u === path;
}

function linkAttrs(n: MenuNode, path: string): Raw {
  return attrs({
    href: n.url,
    class: n.cls,
    target: n.target ?? null,
    rel: n.target === '_blank' ? (n.rel ? `${n.rel} noopener` : 'noopener') : n.rel,
    'aria-current': isCurrent(n.url, path) ? 'page' : null,
  });
}

/** Desktop navigation: submenus open on :hover and :focus-within (keyboard reachable, no JS). */
export function navMenu(items: MenuNode[], label: string, s: RenderState, cls = 'nav'): Raw {
  if (!items.length) return html``;
  const list = (nodes: MenuNode[], depth: number): Raw =>
    html`<ul class="${depth ? 'sub' : 'menu'}">${nodes.map((n) =>
      n.children.length
        ? html`<li class="has-sub"><a${linkAttrs(n, s.path)}>${n.label}${ICONS.chevron}</a>${list(n.children, depth + 1)}</li>`
        : html`<li><a${linkAttrs(n, s.path)}>${n.label}</a></li>`,
    )}</ul>`;
  return html`<nav class="${cls}" aria-label="${label}">${list(items, 0)}</nav>`;
}

/** Drawer navigation: submenus are <details> (tap to expand, no JS). */
export function drawerMenu(items: MenuNode[], label: string, s: RenderState): Raw {
  if (!items.length) return html``;
  const lis = (nodes: MenuNode[]): Raw =>
    html`${nodes.map((n) =>
      n.children.length
        ? html`<li><details><summary>${n.label}</summary><ul><li><a${linkAttrs(n, s.path)}>${n.label}</a></li>${lis(n.children)}</ul></details></li>`
        : html`<li><a${linkAttrs(n, s.path)}>${n.label}</a></li>`,
    )}`;
  return html`<nav class="dnav" aria-label="${label}"><ul>${lis(items)}</ul></nav>`;
}

// ── forms ─────────────────────────────────────────────────────────────────────────────────

let formSeq = 0;
export function searchForm(value = '', cls = 'search-form', type: string | null = null): Raw {
  const id = `q${++formSeq}`;
  return html`<form class="${cls}" role="search" action="/search" method="get"><label class="sr" for="${id}">Search</label><input id="${id}" type="search" name="q" value="${value}" placeholder="Search…" required maxlength="200">${
    type && html`<input type="hidden" name="type" value="${type}">`
  }<button type="submit" class="btn">${ICONS.search}<span class="sr">Search</span></button></form>`;
}
/** Form ids are per document; reset at the start of each render. */
export const resetIds = () => {
  formSeq = 0;
};

// ── dates ─────────────────────────────────────────────────────────────────────────────────

const fmtCache = new Map<string, Intl.DateTimeFormat>();
export function formatDate(ts: number, s: RenderState): string {
  const key = `${s.lang}|${s.timezone}`;
  let f = fmtCache.get(key);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat(s.lang, { dateStyle: 'medium', timeZone: s.timezone });
    } catch {
      f = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' });
    }
    if (fmtCache.size > 50) fmtCache.clear();
    fmtCache.set(key, f);
  }
  return f.format(new Date(ts * 1000));
}
export const isoDate = (ts: number) => new Date(ts * 1000).toISOString();

// ── post bits ─────────────────────────────────────────────────────────────────────────────

export function termLinks(terms: TermLink[]): Raw {
  return html`${terms.map((t, i) => html`${i ? ', ' : ''}<a href="${t.url}" rel="tag">${t.name}</a>`)}`;
}

export function postMeta(
  p: PostCard,
  items: SingleLayout['meta'] | ArchiveLayout['meta'],
  s: RenderState,
): Raw {
  const out: Raw[] = [];
  for (const it of items) {
    if (it === 'author' && p.author)
      out.push(
        p.author.url
          ? html`<span class="m-author">By <a href="${p.author.url}" rel="author">${p.author.name}</a></span>`
          : html`<span class="m-author">By ${p.author.name}</span>`,
      );
    else if (it === 'date')
      out.push(
        html`<time class="m-date" datetime="${isoDate(p.publishedAt)}">${formatDate(p.publishedAt, s)}</time>`,
      );
    else if (it === 'updated' && p.updatedAt > p.publishedAt + 86400)
      out.push(
        html`<span class="m-updated">Updated <time datetime="${isoDate(p.updatedAt)}">${formatDate(p.updatedAt, s)}</time></span>`,
      );
    else if (it === 'terms' && p.terms.length)
      out.push(html`<span class="m-terms">${termLinks(p.terms)}</span>`);
    else if (it === 'reading' && p.readingMinutes > 0)
      out.push(html`<span class="m-reading">${p.readingMinutes} min read</span>`);
  }
  return out.length ? html`<div class="meta">${out}</div>` : html``;
}

export function card(
  p: PostCard,
  o: { showImage: boolean; excerptWords: number; meta: ArchiveLayout['meta']; heading: 'h2' | 'h3' },
  s: RenderState,
): Raw {
  const excerpt = o.excerptWords > 0 ? truncateWords(p.excerpt, o.excerptWords) : '';
  const title = html`<a href="${p.url}">${p.title || '(no title)'}</a>`;
  return html`<article class="card">${
    o.showImage &&
    p.image &&
    html`<a class="card-img" href="${p.url}" tabindex="-1" aria-hidden="true">${picture(p.image, {
      sizes: '(min-width: 1024px) 400px, 100vw',
    })}</a>`
  }<div class="card-body">${o.heading === 'h2' ? html`<h2 class="card-title">${title}</h2>` : html`<h3 class="card-title">${title}</h3>`}${postMeta(
    p,
    o.meta,
    s,
  )}${excerpt && html`<p class="card-excerpt">${excerpt}</p>`}</div></article>`;
}

export function truncateWords(text: string, n: number): string {
  const words = text.trim().split(/\s+/);
  if (words.length <= n) return text.trim();
  return `${words
    .slice(0, n)
    .join(' ')
    .replace(/[,.;:!?…]+$/, '')}…`;
}

// ── breadcrumbs & pagination ──────────────────────────────────────────────────────────────

export function breadcrumbs(trail: Array<{ title: string; url: string | null }>): Raw {
  if (trail.length < 2) return html``;
  return html`<nav class="crumbs" aria-label="Breadcrumb"><ol>${trail.map((t, i) =>
    i === trail.length - 1 || !t.url
      ? html`<li><span aria-current="page">${t.title}</span></li>`
      : html`<li><a href="${t.url}">${t.title}</a></li>`,
  )}</ol></nav>`;
}

export const pageUrl = (p: Paging, n: number) =>
  p.query !== undefined
    ? `${p.base}?${p.query}${n > 1 ? `${p.query ? '&' : ''}page=${n}` : ''}`
    : n <= 1
      ? p.base
      : `${p.base === '/' ? '' : p.base}/page/${n}`;

export function pagination(p: Paging): Raw {
  if (p.totalPages <= 1) return html``;
  const pages = new Set<number>([1, p.totalPages, p.page - 1, p.page, p.page + 1]);
  const list = [...pages].filter((n) => n >= 1 && n <= p.totalPages).sort((a, b) => a - b);
  const items: Raw[] = [];
  let last = 0;
  for (const n of list) {
    if (n - last > 1) items.push(html`<li class="gap" aria-hidden="true">…</li>`);
    items.push(
      n === p.page
        ? html`<li><span aria-current="page">${n}</span></li>`
        : html`<li><a href="${pageUrl(p, n)}">${n}</a></li>`,
    );
    last = n;
  }
  return html`<nav class="pagination" aria-label="Pagination">${
    p.page > 1 && html`<a class="prev" rel="prev" href="${pageUrl(p, p.page - 1)}">Previous</a>`
  }<ol>${items}</ol>${p.page < p.totalPages && html`<a class="next" rel="next" href="${pageUrl(p, p.page + 1)}">Next</a>`}</nav>`;
}

export const classes = cx;
