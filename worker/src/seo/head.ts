/**
 * SEO head for one public page: title (templates), meta description, robots, canonical, Open Graph,
 * X card, hreflang alternates, verification tags and the JSON-LD graph. Pure: the render path hands
 * in what its two D1 round trips already loaded; nothing here queries.
 */

import { isRtl, localeName } from '@masterpress/shared/content';
import {
  isArticleType,
  type Robots,
  renderTitle,
  robotsContent,
  type SeoSettings,
} from '@masterpress/shared/seo';
import type { HeadInfo } from '@masterpress/theme-atlas';
import { buildGraph, type GraphInput, type LdImage, type LdPerson, serializeGraph } from './jsonld';

/** seo_meta columns as the public DAL returns them (JSON columns still strings). */
export interface SeoRow {
  title: string | null;
  description: string | null;
  canonical: string | null;
  robots: string | null;
  primaryTermId: number | null;
  schemaType: string | null;
  breadcrumbTitle: string | null;
  og: string | null;
  twitter: string | null;
  /** og image override (joined media row). */
  oKey: string | null;
  oW: number | null;
  oH: number | null;
  oAlt: string | null;
  oVariants: string | null;
}

export interface SeoPage {
  kind: 'single' | 'home' | 'archive' | 'author' | 'search' | '404';
  path: string;
  page: number;
  pages: number;
  /** %title%: post title, term name, type label, author name, posts page title. */
  name: string;
  template: keyof SeoSettings['titles'];
  /** Per-type title template / noindex / schema (singles and type archives). */
  postType?: string;
  taxonomy?: string;
  row?: SeoRow | null;
  fallbackDescription: string;
  image: LdImage | null;
  lang: string;
  publishedAt?: number | null;
  modifiedAt?: number | null;
  breadcrumbs: Array<{ name: string; url: string }>;
  translations?: Array<{ locale: string | null; path: string }>;
  article?: { author: LdPerson | null; section: string | null; tags: string[]; wordCount: number };
  person?: LdPerson;
  items?: Array<{ url: string; name: string }>;
  faq?: Array<{ q: string; a: string }>;
  videos?: GraphInput['videos'];
  query?: string;
}

export interface SeoSite {
  origin: string;
  name: string;
  tagline: string;
  locale: string;
  seo: SeoSettings;
  /** Site logo (publisher), absolute or root-relative. */
  logo: LdImage | null;
  /** Fallback share image. */
  socialImage: LdImage | null;
  sameAs: string[];
  mediaBase: string;
}

const parse = <T>(s: string | null | undefined): T | null => {
  if (!s) return null;
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
};

export function absolute(origin: string, url: string): string {
  return url.startsWith('/') && !url.startsWith('//') ? origin + url : url;
}

/** "en" → "en_US", "pt-BR" → "pt_BR" (og:locale wants language_TERRITORY). */
const DEFAULT_TERRITORY: Record<string, string> = {
  en: 'US',
  ar: 'AR',
  zh: 'CN',
  ja: 'JP',
  ko: 'KR',
  hi: 'IN',
  ur: 'PK',
  sv: 'SE',
  da: 'DK',
  cs: 'CZ',
  el: 'GR',
  he: 'IL',
  uk: 'UA',
  vi: 'VN',
  fa: 'IR',
  bn: 'BD',
  sl: 'SI',
  et: 'EE',
  ms: 'MY',
  nb: 'NO',
};
export function ogLocale(lang: string): string {
  const [l, r] = lang.split('-');
  const base = (l ?? 'en').toLowerCase();
  return `${base}_${(r ?? DEFAULT_TERRITORY[base] ?? base).toUpperCase()}`;
}

interface MediaLike {
  key: string | null;
  w: number | null;
  h: number | null;
  alt: string | null;
  variants: string | null;
}

/**
 * Best share image: the smallest WebP variant at least 1200 px wide (Facebook/X/LinkedIn all take
 * WebP; none take AVIF), else the widest WebP, else the original.
 */
export function shareImage(m: MediaLike, base: string): LdImage | null {
  if (!m.key) return null;
  const vs =
    parse<Array<{ w: number; h: number | null; fmt: string; key: string }>>(m.variants)?.filter(
      (v) => v.fmt === 'webp',
    ) ?? [];
  vs.sort((a, b) => a.w - b.w);
  const v = vs.find((x) => x.w >= 1200) ?? vs[vs.length - 1];
  const original = !/\.avif$/i.test(m.key);
  if (v && (!original || (m.w ?? 0) > v.w || vs.some((x) => x.w >= 1200))) {
    const h = v.h ?? (m.w && m.h ? Math.round((v.w * m.h) / m.w) : null);
    return { url: base + v.key, width: v.w, height: h, alt: m.alt ?? '' };
  }
  if (!original) return null;
  return { url: base + m.key, width: m.w, height: m.h, alt: m.alt ?? '' };
}

export function buildHead(site: SeoSite, p: SeoPage): HeadInfo {
  const s = site.seo;
  const o = site.origin;
  const row = p.row ?? null;
  const typeCfg = p.postType ? s.types[p.postType] : undefined;
  const url = o + p.path;

  // ── title ──
  const tpl =
    p.kind === 'single' && typeCfg?.title
      ? typeCfg.title
      : p.kind === 'archive' && !p.taxonomy && typeCfg?.title && p.template === 'archive'
        ? typeCfg.title
        : s.titles[p.template];
  const vars = {
    title: p.name,
    sitename: site.name,
    tagline: site.tagline,
    sep: s.separator,
    page: p.page,
    pages: p.pages,
    query: p.query ?? '',
  };
  const title = row?.title ? renderTitle(row.title, vars) : renderTitle(tpl, vars);
  const description =
    (row?.description ? renderTitle(row.description, { ...vars, page: 1 }) : '') ||
    (p.kind === 'home' && p.path === '/' && s.homeDescription) ||
    p.fallbackDescription;

  // ── robots + canonical ──
  const robots = parse<Robots>(row?.robots);
  const forceNoindex =
    p.kind === '404' ||
    p.kind === 'search' ||
    (p.kind === 'single' && !!typeCfg?.noindex) ||
    (p.kind === 'archive' && !!p.taxonomy && !!s.taxonomies[p.taxonomy]?.noindex) ||
    (p.kind === 'archive' && !p.taxonomy && !!typeCfg?.noindex) ||
    (p.kind === 'author' && s.authors.noindex);
  const robotsMeta = robotsContent(robots, forceNoindex);
  const canonical = p.kind === '404' ? null : row?.canonical || (p.kind === 'search' ? `${o}/search` : url);

  if (p.kind === '404') return { title, description: '', canonical: null, robots: robotsMeta };

  // ── images ──
  const ogOverride = parse<{ title?: string; description?: string; imageId?: number }>(row?.og);
  const twOverride = parse<{ title?: string; description?: string }>(row?.twitter);
  const overrideImg = row?.oKey
    ? shareImage(
        { key: row.oKey, w: row.oW, h: row.oH, alt: row.oAlt, variants: row.oVariants },
        site.mediaBase,
      )
    : null;
  const img = overrideImg ?? p.image ?? site.socialImage;
  const absImg = img ? { ...img, url: absolute(o, img.url) } : null;

  // ── schema type ──
  const schemaType =
    p.kind === 'single'
      ? row?.schemaType ||
        typeCfg?.schemaType ||
        (p.postType === 'post' ? 'BlogPosting' : p.postType === 'page' ? 'WebPage' : 'Article')
      : null;
  const isArticle = !!schemaType && isArticleType(schemaType);
  const iso = (t: number | null | undefined) => (t ? new Date(t * 1000).toISOString() : '');

  const og: HeadInfo['og'] = {
    type: isArticle ? 'article' : p.kind === 'author' ? 'profile' : 'website',
    title: ogOverride?.title || title,
    description: ogOverride?.description || description,
    url: canonical,
    locale: ogLocale(p.lang),
    image: absImg
      ? { url: absImg.url, width: absImg.width, height: absImg.height, alt: absImg.alt ?? '' }
      : null,
    ...(isArticle && p.article
      ? {
          article: {
            publishedTime: iso(p.publishedAt),
            modifiedTime: iso(p.modifiedAt ?? p.publishedAt),
            section: p.article.section,
            tags: p.article.tags.slice(0, 10),
          },
        }
      : {}),
  };
  const twitter: HeadInfo['twitter'] = {
    card: absImg ? 'summary_large_image' : 'summary',
    site: s.social.twitterSite || null,
    title: twOverride?.title || null,
    description: twOverride?.description || null,
    image: null,
    imageAlt: absImg?.alt || null,
  };

  // ── hreflang ──
  let alternates: HeadInfo['alternates'];
  if (p.translations && p.translations.length > 1) {
    alternates = p.translations.map((t) => ({ hreflang: t.locale ?? site.locale, href: o + t.path }));
    const def = p.translations.find((t) => !t.locale || t.locale === site.locale);
    if (def) alternates.push({ hreflang: 'x-default', href: o + def.path });
  }

  // ── feed discovery: the site feed everywhere, plus this archive's own feed ──
  const feeds: NonNullable<HeadInfo['feeds']> = [];
  if (s.feeds.enabled) {
    feeds.push({ title: `${site.name} » Feed`, href: `${o}/feed` });
    if ((p.kind === 'archive' || p.kind === 'author') && p.path !== '/')
      feeds.push({
        title: `${site.name} » ${p.name} Feed`,
        href: `${o}${p.path.replace(/\/page\/\d+$/, '')}/feed`,
      });
  }

  // ── verification (home page only, where the consoles look) ──
  const verification: NonNullable<HeadInfo['verification']> = [];
  if (p.path === '/') {
    const v = s.verification;
    if (v.google) verification.push({ name: 'google-site-verification', content: v.google });
    if (v.bing) verification.push({ name: 'msvalidate.01', content: v.bing });
    if (v.yandex) verification.push({ name: 'yandex-verification', content: v.yandex });
    if (v.pinterest) verification.push({ name: 'p:domain_verify', content: v.pinterest });
  }

  // ── JSON-LD ──
  const graph = buildGraph({
    origin: o,
    site: { name: site.name, description: site.tagline, lang: site.locale },
    publisher: {
      kind: s.entity.kind,
      name: s.entity.name || site.name,
      logo: site.logo ? { ...site.logo, url: absolute(o, site.logo.url) } : null,
      sameAs: site.sameAs,
    },
    page: {
      kind: p.kind,
      url,
      name: title,
      description,
      lang: p.lang,
      pageType: isArticle ? 'WebPage' : (schemaType ?? undefined),
      image: absImg,
      breadcrumbs: p.breadcrumbs.map((b) => ({ name: b.name, url: absolute(o, b.url) })),
      datePublished: p.publishedAt ?? null,
      dateModified: p.modifiedAt ?? p.publishedAt ?? null,
    },
    article:
      isArticle && p.article
        ? {
            type: schemaType!,
            headline: p.name,
            author: p.article.author
              ? { ...p.article.author, url: p.article.author.url ? absolute(o, p.article.author.url) : null }
              : null,
            section: p.article.section,
            keywords: p.article.tags,
            wordCount: p.article.wordCount,
          }
        : undefined,
    person: p.person,
    items: p.items?.map((i) => ({ ...i, url: absolute(o, i.url) })),
    faq: p.faq,
    videos: p.videos,
  });

  return {
    title,
    description,
    canonical,
    robots: robotsMeta,
    og,
    twitter,
    alternates,
    feeds,
    verification,
    jsonLd: serializeGraph(graph),
    lang: p.lang !== site.locale ? p.lang : null,
    rtl: isRtl(p.lang),
    languages:
      p.translations && p.translations.length > 1
        ? p.translations.map((t) => ({
            lang: t.locale ?? site.locale,
            label: localeName(t.locale ?? site.locale),
            href: t.path,
            current: t.path === p.path,
          }))
        : undefined,
  };
}
