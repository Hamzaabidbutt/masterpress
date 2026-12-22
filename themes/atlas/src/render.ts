/**
 * Page assembly: choose the header/footer/sidebar/hooks for the page (conditions), work out which
 * listings the layout needs (so the caller can load them in one batch), and render the document.
 */
import { authorBox, type BuildCtx, footer, header, portals, widgetArea } from './builder';
import { comments } from './comments';
import { anyFact, matchingParts, matchScore, pageFacts, pickPart } from './conditions';
import { customizerCss, layoutCss } from './customizer';
import { html, type Raw, raw } from './html';
import {
  breadcrumbs,
  card,
  pagination,
  picture,
  postMeta,
  type RenderState,
  resetIds,
  searchForm,
  termLinks,
} from './parts';
import {
  type ArchiveLayout,
  type FooterData,
  type HeaderData,
  type HookName,
  type SidebarData,
  type SingleLayout,
  singleDefaults,
  type Widget,
} from './schema';
import type {
  HeadInfo,
  Needs,
  NeedsData,
  PageContext,
  Part,
  RenderInput,
  SinglePost,
  ThemeData,
} from './types';

export interface Resolved {
  facts: Set<string>;
  header: Part<HeaderData> | null;
  footer: Part<FooterData> | null;
  sidebar: SidebarData | null;
  side: 'none' | 'left' | 'right';
  width: 'normal' | 'narrow' | 'full' | 'boxed';
  single: SingleLayout | null;
  archive: ArchiveLayout | null;
  hooks: Map<HookName, string[]>;
  transparent: boolean;
}

function pickSidebar(theme: ThemeData, facts: Set<string>, handle: string): SidebarData | null {
  let best: Part<SidebarData> | null = null;
  let bestScore = 1;
  for (const p of theme.sidebars) {
    const sc = matchScore(p.conditions, facts);
    if (sc > bestScore || (sc === bestScore && best && sc > 1 && p.priority < best.priority)) {
      best = p;
      bestScore = sc;
    }
  }
  // A sidebar with specific conditions for this page wins; otherwise the layout's named sidebar.
  if (best) return best.data;
  const named = theme.sidebars.find((p) => p.data.handle === handle);
  return named && matchScore(named.conditions, facts) >= 0 ? named.data : null;
}

export function resolveLayout(theme: ThemeData, ctx: PageContext): Resolved {
  const facts = pageFacts(ctx);
  const c = theme.customizer;
  let single: SingleLayout | null = null;
  let archive: ArchiveLayout | null = null;
  let side: Resolved['side'] = 'none';
  let width: Resolved['width'] = 'normal';
  let handle = 'primary';
  let post: SinglePost | null = null;

  if (ctx.kind === 'single') {
    post = ctx.post;
    single = c.single[post.type] ?? singleDefaults(post.type);
    side = single.sidebar;
    width = single.style;
    handle = single.sidebarName;
    const o = post.overrides;
    if (o.sidebar && o.sidebar !== 'default') side = o.sidebar;
    if (o.sidebarName) handle = o.sidebarName;
    if (o.width && o.width !== 'default') width = o.width;
  } else if (ctx.kind === '404') {
    archive = c.archive;
    side = 'none';
  } else {
    archive = ctx.kind === 'search' ? c.search : c.archive;
    side = archive.sidebar;
    width = archive.style;
    handle = archive.sidebarName;
  }

  const hdr = post?.overrides.hideHeader ? null : pickPart(theme.headers, facts);
  const ftr = post?.overrides.hideFooter ? null : pickPart(theme.footers, facts);
  const sidebar = side === 'none' || width === 'full' ? null : pickSidebar(theme, facts, handle);
  const hooks = new Map<HookName, string[]>();
  for (const h of matchingParts(theme.hooks, facts)) {
    if (!h.hook || !h.data.html) continue;
    const list = hooks.get(h.hook) ?? [];
    list.push(h.data.html);
    hooks.set(h.hook, list);
  }
  const transparent = !!hdr && (post?.overrides.transparentHeader || anyFact(hdr.data.transparentOn, facts));
  return {
    facts,
    header: hdr,
    footer: ftr,
    sidebar,
    side: sidebar ? side : 'none',
    width,
    single,
    archive,
    hooks,
    transparent,
  };
}

/** Listing data the chosen layout needs. The caller loads it (recording dependencies) before render. */
export function collectNeeds(theme: ThemeData, r: Resolved, ctx: PageContext): Needs {
  const needs: Needs = { recent: [], terms: [], related: 0 };
  const seen = new Set<string>();
  const visitWidgets = (ws: Widget[]) => {
    for (const w of ws) {
      if (w.type === 'recent-posts') {
        const k = `${w.postType}:${w.count}`;
        if (!seen.has(k)) {
          seen.add(k);
          needs.recent.push({ postType: w.postType, count: w.count });
        }
      } else if (w.type === 'terms' && !needs.terms.includes(w.taxonomy)) needs.terms.push(w.taxonomy);
      else if (w.type === 'related' && ctx.kind === 'single')
        needs.related = Math.max(needs.related, w.count);
    }
  };
  if (r.sidebar) visitWidgets(r.sidebar.widgets);
  // Widget areas placed in the header, drawer or footer.
  const areas = new Set<string>();
  const scan = (els: Array<{ type: string; sidebar?: string }>) => {
    for (const e of els) if (e.type === 'widgets' && e.sidebar) areas.add(e.sidebar);
  };
  if (r.header) {
    for (const set of [r.header.data.desktop, r.header.data.mobile])
      for (const row of Object.values(set)) for (const slot of Object.values(row.slots)) scan(slot);
    scan(r.header.data.drawer);
  }
  if (r.footer) for (const row of Object.values(r.footer.data)) for (const col of row.cols) scan(col);
  for (const h of areas) {
    const sb = theme.sidebars.find((p) => p.data.handle === h);
    if (sb) visitWidgets(sb.data.widgets);
  }
  if (ctx.kind === 'single' && r.single?.related) needs.related = Math.max(needs.related, 3);
  return needs;
}

const hook = (r: Resolved, name: HookName): Raw => {
  const list = r.hooks.get(name);
  return list
    ? html`${list.map((h) => html`<div class="hook hook-${name.replaceAll('_', '-')}">${raw(h)}</div>`)}`
    : html``;
};

function singleMain(
  ctx: Extract<PageContext, { kind: 'single' }>,
  r: Resolved,
  b: BuildCtx,
): { above: Raw; main: Raw } {
  const p = ctx.post;
  const L = r.single!;
  const showTitle = L.title !== 'hidden' && !p.overrides.hideTitle;
  const trail =
    L.breadcrumbs && !ctx.isFront
      ? [
          { title: 'Home', url: '/' },
          ...(p.ancestors.length
            ? p.ancestors
            : p.primaryTerm
              ? [{ title: p.primaryTerm.name, url: p.primaryTerm.url }]
              : []),
          { title: p.title, url: null },
        ]
      : [];
  const featured = p.image && L.featured !== 'hidden' ? p.image : null;
  const titleBlock = html`${breadcrumbs(trail)}${hook(r, 'before_title')}${
    showTitle && html`<h1 class="entry-title">${p.title}</h1>`
  }${postMeta(p, L.meta, b.s)}${hook(r, 'after_title')}`;

  let above = html``;
  if (L.title === 'above' && showTitle) {
    above = html`<div class="hero${featured && L.featured === 'above' ? ' has-img' : ''}">${
      featured &&
      L.featured === 'above' &&
      picture(featured, { sizes: '100vw', eager: true, cls: 'hero-img' })
    }<div class="container hero-in">${titleBlock}</div></div>`;
  } else if (featured && L.featured === 'above') {
    above = html`<figure class="featured featured-wide">${picture(featured, { sizes: '100vw', eager: true })}</figure>`;
  }

  const tags = p.terms.filter((t) => t.id !== p.primaryTerm?.id);
  const main = html`<article class="entry type-${p.type}">${
    L.title !== 'above' && html`<header class="entry-header">${titleBlock}</header>`
  }${
    featured &&
    L.featured === 'below-title' &&
    html`<figure class="featured">${picture(featured, {
      sizes: '(min-width: 1024px) 800px, 100vw',
      eager: true,
    })}</figure>`
  }${hook(r, 'before_content')}<div class="entry-content">${raw(p.html)}</div>${hook(r, 'after_content')}${
    L.meta.includes('terms') || !tags.length
      ? ''
      : html`<footer class="entry-footer"><span class="m-terms">${termLinks(tags)}</span></footer>`
  }${L.authorBox && p.author && authorBox(p.author)}</article>${
    L.prevNext &&
    (ctx.prev || ctx.next) &&
    html`<nav class="post-nav" aria-label="More posts">${
      ctx.prev &&
      html`<a class="pn-prev" rel="prev" href="${ctx.prev.url}"><span>Previous</span>${ctx.prev.title}</a>`
    }${ctx.next && html`<a class="pn-next" rel="next" href="${ctx.next.url}"><span>Next</span>${ctx.next.title}</a>`}</nav>`
  }${
    L.related &&
    b.data.related.length > 0 &&
    html`<section class="related" aria-labelledby="related-h"><h2 id="related-h">Related</h2><div class="cards grid c-3">${b.data.related
      .slice(0, 3)
      .map((x) =>
        card(x, { showImage: true, excerptWords: 0, meta: ['date'], heading: 'h3' }, b.s),
      )}</div></section>`
  }${p.comments && comments(p.comments, p.id, b.s)}`;
  return { above, main };
}

function listMain(
  ctx: Extract<PageContext, { kind: 'home' | 'archive' | 'search' }>,
  r: Resolved,
  b: BuildCtx,
): Raw {
  const A = r.archive!;
  let head: Raw;
  if (ctx.kind === 'search') {
    const f = ctx.filters ?? [];
    head = html`<header class="page-header"><h1>${ctx.query ? html`Search results for “${ctx.query}”` : 'Search'}</h1>${searchForm(ctx.query, 'search-form', ctx.type ?? null)}${
      f.length > 1 &&
      html`<nav class="search-filters" aria-label="Filter results"><ul>${f.map((x) =>
        x.current
          ? html`<li><a href="${x.url}" aria-current="true">${x.label}</a></li>`
          : html`<li><a href="${x.url}">${x.label}</a></li>`,
      )}</ul></nav>`
    }${
      ctx.query &&
      ctx.total !== undefined &&
      html`<p class="search-count" role="status">${
        ctx.total === 0
          ? 'No results'
          : `${ctx.totalCapped ? 'More than ' : ''}${ctx.total.toLocaleString('en')} ${ctx.total === 1 ? 'result' : 'results'}`
      }</p>`
    }</header>`;
  } else if (ctx.kind === 'archive') {
    head = html`<header class="page-header"><h1>${ctx.archive.title}</h1>${
      ctx.archive.description && html`<p class="archive-desc">${ctx.archive.description}</p>`
    }</header>`;
  } else {
    head = ctx.isFront
      ? html`<header class="page-header sr"><h1>${ctx.title}</h1></header>`
      : html`<header class="page-header"><h1>${ctx.title}</h1></header>`;
  }
  const posts = ctx.posts;
  const body = posts.length
    ? html`<div class="cards ${A.cards} c-${A.cards === 'grid' ? A.columns : 1}">${posts.map((p) =>
        card(p, { showImage: A.showImage, excerptWords: A.excerptWords, meta: A.meta, heading: 'h2' }, b.s),
      )}</div>${pagination(ctx.paging)}`
    : html`<p class="empty">${ctx.kind === 'search' ? 'Nothing matched your search. Try different words.' : 'Nothing here yet.'}</p>`;
  return html`${hook(r, 'before_content')}${head}${body}${hook(r, 'after_content')}`;
}

function notFoundMain(r: Resolved): Raw {
  return html`${hook(r, 'before_content')}<header class="page-header"><h1>Page not found</h1></header><p>The page you were looking for doesn’t exist or has moved.</p>${searchForm()}<p><a href="/">Go to the home page</a></p>${hook(
    r,
    'after_content',
  )}`;
}

/** The page's inline CSS: customizer variables + the chosen header/footer row variables. */
export function inlineCss(theme: ThemeData, r: Resolved): string {
  return (
    customizerCss(theme.customizer) +
    layoutCss(r.header?.data ?? null, r.footer?.data ?? null, theme.site.identity.logoWidth) +
    (theme.customizer.css ?? '')
  );
}

export function speculationRules(mode: 'off' | 'conservative' | 'moderate'): string | null {
  if (mode === 'off') return null;
  return JSON.stringify({
    prefetch: [
      {
        where: {
          and: [
            { href_matches: '/*' },
            { not: { href_matches: '/search*' } },
            { not: { selector_matches: '[rel~=nofollow]' } },
          ],
        },
        eagerness: mode,
      },
    ],
  });
}

export function renderPage(input: RenderInput, r: Resolved): string {
  resetIds();
  const { theme, ctx } = input;
  const s: RenderState = {
    path: input.path,
    lang: input.head.lang || theme.site.lang,
    languages: input.head.languages ?? [],
    timezone: theme.site.timezone,
    portals: { search: false, drawer: false },
  };
  const b: BuildCtx = { theme, ctx, data: input.data, s };

  let above = html``;
  let main: Raw;
  if (ctx.kind === 'single') ({ above, main } = singleMain(ctx, r, b));
  else if (ctx.kind === '404') main = notFoundMain(r);
  else main = listMain(ctx, r, b);

  // A transparent header needs something to sit on: only over a hero / wide featured image.
  const transparent = r.transparent && above.s.length > 0;
  const hdr = r.header ? header(r.header.data, b, transparent) : html``;
  const sidebar = r.sidebar ? widgetArea(r.sidebar, b, 'widgets') : html``;
  const ftr = r.footer ? footer(r.footer.data, b) : html``;
  const pop = portals(r.header?.data ?? null, b);
  const h = input.head;
  const bodyCls = `ctx-${ctx.kind}${ctx.kind === 'single' ? ` type-${ctx.post.type}` : ''}${transparent ? ' has-transparent-header' : ''}`;
  const wrapCls = `wrap w-${r.width}${r.side !== 'none' ? ` sb-${r.side}` : ''}`;

  return `<!doctype html>${html`<html lang="${h.lang || theme.site.lang}"${h.rtl ? raw(' dir="rtl"') : ''}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${h.title}</title>${
    h.description && html`<meta name="description" content="${h.description}">`
  }${h.robots && html`<meta name="robots" content="${h.robots}">`}${h.canonical && html`<link rel="canonical" href="${h.canonical}">`}${
    !!h.alternates?.length &&
    h.alternates.map((a) => html`<link rel="alternate" hreflang="${a.hreflang}" href="${a.href}">`)
  }${
    !!h.feeds?.length &&
    h.feeds.map(
      (f) => html`<link rel="alternate" type="application/rss+xml" title="${f.title}" href="${f.href}">`,
    )
  }<link rel="stylesheet" href="${theme.site.cssHref}"><style>${raw(input.inlineCss)}</style>${socialTags(h, theme.site.name)}${
    !!h.verification?.length &&
    h.verification.map((v) => html`<meta name="${v.name}" content="${v.content}">`)
  }${input.speculation && html`<script type="speculationrules">${raw(input.speculation)}</script>`}${
    h.jsonLd && html`<script type="application/ld+json">${raw(h.jsonLd)}</script>`
  }${theme.site.icon && html`<link rel="icon" href="${theme.site.icon}">`}${input.code ? raw(input.code.head) : ''}</head><body class="${bodyCls}"><a class="skip" href="#main">Skip to content</a>${hook(r, 'before_header')}${hdr}${hook(
    r,
    'after_header',
  )}${above}<div class="${wrapCls}"><main id="main" class="content" tabindex="-1">${main}</main>${
    r.sidebar &&
    html`<aside class="sidebar${r.sidebar.sticky ? ' sticky' : ''}" aria-label="Sidebar">${sidebar}</aside>`
  }</div>${hook(r, 'before_footer')}${ftr}${pop}${input.code ? raw(input.code.body) : ''}</body></html>`}`;
}

/** Open Graph + X card meta. Without explicit og data, a minimal website card from the head. */
function socialTags(h: HeadInfo, siteName: string): Raw {
  const og = h.og ?? {
    type: 'website' as const,
    title: h.title,
    description: h.description,
    url: h.canonical,
    locale: '',
    image: null,
  };
  const meta = (p: string, c: string | number | null | undefined) =>
    c === null || c === undefined || c === '' ? null : html`<meta property="${p}" content="${String(c)}">`;
  const name = (n: string, c: string | null | undefined) =>
    c ? html`<meta name="${n}" content="${c}">` : null;
  const tw = h.twitter;
  return html`${meta('og:type', og.type)}${meta('og:title', og.title)}${meta('og:description', og.description)}${meta(
    'og:url',
    og.url,
  )}${meta('og:site_name', siteName)}${meta('og:locale', og.locale)}${
    og.image &&
    html`${meta('og:image', og.image.url)}${meta('og:image:width', og.image.width)}${meta(
      'og:image:height',
      og.image.height,
    )}${meta('og:image:alt', og.image.alt)}`
  }${
    og.article &&
    html`${meta('article:published_time', og.article.publishedTime)}${meta(
      'article:modified_time',
      og.article.modifiedTime,
    )}${meta('article:section', og.article.section)}${og.article.tags.map((t) => meta('article:tag', t))}`
  }${
    tw &&
    html`${name('twitter:card', tw.card)}${name('twitter:site', tw.site)}${name('twitter:title', tw.title)}${name(
      'twitter:description',
      tw.description,
    )}${name('twitter:image', tw.image)}${name('twitter:image:alt', tw.imageAlt)}`
  }`;
}

export type { NeedsData };
