/**
 * Header/footer builder and widget areas. Layout is data (schema.ts); this turns it into markup.
 * No JavaScript: dropdowns use :hover/:focus-within, the mobile drawer and the search box use the
 * HTML `popover` attribute with `popovertarget` buttons, drawer submenus use <details>.
 */
import { html, type Raw, raw } from './html';
import {
  drawerMenu,
  formatDate,
  ICONS,
  isoDate,
  navMenu,
  picture,
  type RenderState,
  searchForm,
} from './parts';
import {
  type Element,
  type FOOTER_LAYOUTS,
  type FooterData,
  type HeaderData,
  type HeaderRow,
  ROWS,
  type SidebarData,
  type Widget,
} from './schema';
import type { NeedsData, PageContext, Part, ThemeData } from './types';

export interface BuildCtx {
  theme: ThemeData;
  ctx: PageContext;
  data: NeedsData;
  s: RenderState;
}

const SOCIAL_LABEL: Record<string, string> = {
  x: 'X',
  facebook: 'Facebook',
  instagram: 'Instagram',
  linkedin: 'LinkedIn',
  youtube: 'YouTube',
  github: 'GitHub',
  mastodon: 'Mastodon',
  bluesky: 'Bluesky',
  tiktok: 'TikTok',
  pinterest: 'Pinterest',
  rss: 'RSS',
};

function social(b: BuildCtx): Raw {
  const items = b.theme.site.identity.social.filter((x) => x.url);
  if (!items.length) return html``;
  return html`<ul class="social">${items.map(
    (x) =>
      html`<li><a href="${x.url}" rel="me noopener" class="sn sn-${x.network}">${SOCIAL_LABEL[x.network] ?? x.network}</a></li>`,
  )}</ul>`;
}

function contact(b: BuildCtx, items: Array<'phone' | 'email' | 'address'>): Raw {
  const c = b.theme.site.identity.contact;
  const out: Raw[] = [];
  for (const it of items) {
    if (it === 'phone' && c.phone)
      out.push(html`<a href="tel:${c.phone.replace(/[^\d+]/g, '')}">${c.phone}</a>`);
    if (it === 'email' && c.email) out.push(html`<a href="mailto:${c.email}">${c.email}</a>`);
    if (it === 'address' && c.address) out.push(html`<span>${c.address}</span>`);
  }
  return out.length ? html`<div class="contact">${out}</div>` : html``;
}

function logo(b: BuildCtx, showTagline: boolean): Raw {
  const { site } = b.theme;
  const inner = site.logo
    ? picture(
        { ...site.logo, alt: site.logo.alt || site.name },
        { sizes: `${site.identity.logoWidth}px`, eager: true, cls: 'logo-img' },
      )
    : html`<span class="site-title">${site.name}</span>`;
  return html`<div class="brand"><a class="logo" href="/" rel="home">${inner}</a>${
    showTagline && site.identity.tagline && html`<span class="tagline">${site.identity.tagline}</span>`
  }</div>`;
}

export function element(el: Element, b: BuildCtx, where: 'header' | 'drawer' | 'footer'): Raw {
  switch (el.type) {
    case 'logo':
      return logo(b, el.showTagline);
    case 'nav': {
      const items = b.theme.menus[el.menu] ?? [];
      return where === 'drawer'
        ? drawerMenu(items, el.label, b.s)
        : navMenu(items, el.label, b.s, where === 'footer' ? 'nav fnav' : 'nav');
    }
    case 'search':
      if (el.style === 'form' || where !== 'header') return searchForm();
      b.s.portals.search = true;
      return html`<button type="button" class="icon-btn" popovertarget="mp-search" aria-label="Search">${ICONS.search}</button>`;
    case 'button':
      return html`<a class="btn btn-${el.style}" href="${el.url}">${el.label}</a>`;
    case 'html':
      return el.html ? html`<div class="el-html">${raw(el.html)}</div>` : html``;
    case 'social':
      return social(b);
    case 'divider':
      return html`<span class="divider" aria-hidden="true"></span>`;
    case 'contact':
      return contact(b, el.items);
    case 'widgets': {
      const sb = b.theme.sidebars.find((p) => p.data.handle === el.sidebar);
      return sb ? widgetArea(sb.data, b, 'el-widgets') : html``;
    }
    case 'lang':
      return (b.s.languages?.length ?? 0) > 1
        ? html`<nav class="langs" aria-label="Language"><ul>${b.s.languages!.map(
            (l) =>
              html`<li><a href="${l.href}" hreflang="${l.lang}" lang="${l.lang}"${l.current ? raw(' aria-current="true"') : ''}>${l.label}</a></li>`,
          )}</ul></nav>`
        : html``;
    case 'toggle':
      b.s.portals.drawer = true;
      return html`<button type="button" class="icon-btn toggle" popovertarget="mp-drawer" aria-label="${el.label}">${ICONS.menu}</button>`;
    case 'copyright': {
      const text = el.text
        .replaceAll('{year}', String(new Date().getUTCFullYear()))
        .replaceAll('{site_title}', b.theme.site.name);
      return html`<p class="copyright">${text}</p>`;
    }
  }
}

const elements = (els: Element[], b: BuildCtx, where: 'header' | 'drawer' | 'footer') =>
  html`${els.map((e) => element(e, b, where))}`;

function headerRow(name: string, r: HeaderRow, b: BuildCtx): Raw {
  const s = r.slots;
  if (!s.left.length && !s.centerLeft.length && !s.center.length && !s.centerRight.length && !s.right.length)
    return html``;
  const cls = `hr hr-${name}${r.border ? ' hr-border' : ''}${r.background ? ' has-bg' : ''}`;
  const group = (els: Element[], c: string) =>
    els.length ? html`<div class="${c}">${elements(els, b, 'header')}</div>` : html``;
  return html`<div class="${cls}"><div class="hr-in${r.contained ? ' container' : ''}${s.center.length ? ' has-center' : ''}"><div class="g g-l">${group(
    s.left,
    'slot',
  )}${group(s.centerLeft, 'slot s-cl')}</div>${s.center.length ? html`<div class="g g-c">${group(s.center, 'slot')}</div>` : ''}<div class="g g-r">${group(
    s.centerRight,
    'slot s-cr',
  )}${group(s.right, 'slot s-r')}</div></div></div>`;
}

export function header(h: HeaderData, b: BuildCtx, transparent: boolean): Raw {
  const rows = (set: HeaderData['desktop']) => html`${ROWS.map((r) => headerRow(r, set[r], b))}`;
  const cls = `site-header${h.sticky !== 'none' ? ` sticky-${h.sticky}` : ''}${transparent ? ' is-transparent' : ''}${h.shrink ? ' shrink' : ''}`;
  return html`<header class="${cls}"><div class="hd-d">${rows(h.desktop)}</div><div class="hd-m">${rows(h.mobile)}</div></header>`;
}

/** Popovers referenced by header buttons; rendered once, after the page content. */
export function portals(h: HeaderData | null, b: BuildCtx): Raw {
  const out: Raw[] = [];
  if (b.s.portals.drawer && h)
    out.push(
      html`<div id="mp-drawer" class="drawer" popover><div class="drawer-top"><button type="button" class="icon-btn" popovertarget="mp-drawer" popovertargetaction="hide" aria-label="Close menu">${ICONS.close}</button></div>${elements(
        h.drawer,
        b,
        'drawer',
      )}</div>`,
    );
  if (b.s.portals.search)
    out.push(html`<div id="mp-search" class="search-pop" popover>${searchForm()}</div>`);
  return html`${out}`;
}

const LAYOUT_COLS: Record<(typeof FOOTER_LAYOUTS)[number], string> = {
  equal: '',
  '2-1': 'l-2-1',
  '1-2': 'l-1-2',
  '1-1-2': 'l-1-1-2',
  '2-1-1': 'l-2-1-1',
  '1-2-1': 'l-1-2-1',
};

export function footer(f: FooterData, b: BuildCtx): Raw {
  const rows = ROWS.map((name) => {
    const r = f[name];
    if (!r.visible) return html``;
    const cols = r.cols.slice(0, r.columns);
    if (!cols.some((c) => c.length)) return html``;
    const layout =
      LAYOUT_COLS[r.layout] && r.columns === r.layout.split('-').length
        ? LAYOUT_COLS[r.layout]
        : `c-${r.columns}`;
    return html`<div class="fr fr-${name}${r.background ? ' has-bg' : ''}"><div class="fr-in ${layout} stack-${r.stack} a-${r.align}${
      r.contained ? ' container' : ''
    }">${cols.map((c) => html`<div class="fc">${elements(c, b, 'footer')}</div>`)}</div></div>`;
  });
  return html`<footer class="site-footer">${rows}</footer>`;
}

// ── widgets ───────────────────────────────────────────────────────────────────────────────

function widgetBody(w: Widget, b: BuildCtx): Raw | null {
  switch (w.type) {
    case 'recent-posts': {
      const list = b.data.recent[`${w.postType}:${w.count}`] ?? [];
      if (!list.length) return null;
      return html`<ul class="w-posts">${list.map(
        (p) =>
          html`<li>${w.showImage && p.image && html`<span class="w-thumb">${picture(p.image, { sizes: '64px' })}</span>`}<a href="${p.url}">${
            p.title || '(no title)'
          }</a>${w.showDate && html`<time datetime="${isoDate(p.publishedAt)}">${formatDate(p.publishedAt, b.s)}</time>`}</li>`,
      )}</ul>`;
    }
    case 'terms': {
      const list = b.data.terms[w.taxonomy] ?? [];
      if (!list.length) return null;
      if (w.style === 'cloud')
        return html`<p class="w-cloud">${list.map((t) => html`<a href="${t.url}" rel="tag">${t.name}</a> `)}</p>`;
      return html`<ul class="w-terms">${list.map(
        (t) =>
          html`<li class="d${Math.min(t.depth ?? 0, 3)}"><a href="${t.url}">${t.name}</a>${w.showCount && html` <span class="count">(${t.count ?? 0})</span>`}</li>`,
      )}</ul>`;
    }
    case 'search':
      return searchForm();
    case 'menu': {
      const items = b.theme.menus[w.menu] ?? [];
      return items.length ? navMenu(items, w.title || 'Menu', b.s, 'wnav') : null;
    }
    case 'social':
      return social(b);
    case 'html':
      return w.html ? raw(w.html) : null;
    case 'author': {
      if (b.ctx.kind !== 'single' || !b.ctx.post.author) return null;
      return authorBox(b.ctx.post.author);
    }
    case 'toc': {
      if (b.ctx.kind !== 'single') return null;
      const hs = b.ctx.post.headings.filter((h) => h.level === 2 || h.level === 3);
      if (hs.length < 2) return null;
      return html`<nav class="w-toc" aria-label="${w.title || 'On this page'}"><ol>${hs.map(
        (h) => html`<li class="l${h.level}"><a href="#${h.id}">${h.text}</a></li>`,
      )}</ol></nav>`;
    }
    case 'related': {
      if (b.ctx.kind !== 'single' || !b.data.related.length) return null;
      return html`<ul class="w-posts">${b.data.related.slice(0, w.count).map((p) => html`<li><a href="${p.url}">${p.title}</a></li>`)}</ul>`;
    }
  }
}

export function authorBox(a: NonNullable<Extract<PageContext, { kind: 'single' }>['post']['author']>): Raw {
  return html`<div class="author-box">${a.avatar && picture(a.avatar, { sizes: '72px', cls: 'avatar' })}<div><p class="author-name">${
    a.url ? html`<a href="${a.url}" rel="author">${a.name}</a>` : a.name
  }</p>${a.bio && html`<p class="author-bio">${a.bio}</p>`}</div></div>`;
}

export function widgetArea(sb: SidebarData, b: BuildCtx, cls: string): Raw {
  const parts: Raw[] = [];
  for (const w of sb.widgets) {
    const body = widgetBody(w, b);
    if (!body) continue;
    parts.push(
      html`<section class="widget w-${w.type}">${w.title && html`<h2 class="widget-title">${w.title}</h2>`}${body}</section>`,
    );
  }
  return parts.length ? html`<div class="${cls}">${parts}</div>` : html``;
}

export function findSidebar(parts: Part<SidebarData>[], handle: string): SidebarData | null {
  return parts.find((p) => p.data.handle === handle)?.data ?? null;
}
