/**
 * Phase 4 exit tests that run outside workerd:
 *  - sitemap XSD validation (sitemaps.org 0.9 + Google image 1.1, libxml2 via xmllint-wasm);
 *  - JSON-LD graphs checked against schema.org's own vocabulary (types, property domains and ranges,
 *    from tests/fixtures/schemaorg) plus Google's required properties and @id integrity;
 *  - the redirect matching matrix and rule validation.
 */
import { readFileSync } from 'node:fs';
import { renderTitle, robotsContent, SeoSettings } from '@masterpress/shared/seo';
import { describe, expect, it } from 'vitest';
import { validateXML } from 'xmllint-wasm';
import { buildHead, type SeoPage, type SeoSite, shareImage } from '../../worker/src/seo/head';
import { buildGraph, type GraphInput, serializeGraph } from '../../worker/src/seo/jsonld';
import {
  matchRedirect,
  normalizeTarget,
  type RedirectRule,
  regexProblem,
} from '../../worker/src/seo/redirects';
import {
  absoluteLoc,
  parseSitemapPath,
  sitemapIndexXml,
  sitemapPath,
  urlsetXml,
} from '../../worker/src/seo/sitemap';

const fixture = (p: string) => readFileSync(new URL(`../fixtures/${p}`, import.meta.url), 'utf8');

// ── sitemaps ─────────────────────────────────────────────────────────────────────────────

async function xsd(xml: string, schema: 'sitemap' | 'siteindex') {
  return validateXML({
    xml: [{ fileName: 'doc.xml', contents: xml }],
    schema: [{ fileName: `${schema}.xsd`, contents: fixture(`xsd/${schema}.xsd`) }],
    preload: [{ fileName: 'sitemap-image.xsd', contents: fixture('xsd/sitemap-image.xsd') }],
  });
}

describe('sitemap XSD validation', () => {
  const O = 'https://blog.example';
  it('urlset with images, escaping, unicode paths and lastmod is valid', async () => {
    const xml = urlsetXml(
      [
        { loc: `${O}/`, lastmod: 1_765_000_000 },
        {
          loc: absoluteLoc(O, '/news/fish-&-chips'),
          lastmod: 1_765_000_123,
          images: [`${O}/m/a.webp`, `${O}/m/a.webp`, "https://cdn.example/b's.jpg?x=1&y=2"],
        },
        { loc: absoluteLoc(O, '/café/naïve <tag>') },
      ],
      true,
    );
    expect(xml).toContain('xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"');
    expect(xml).toContain('/caf%C3%A9/na%C3%AFve%20%3Ctag%3E');
    expect(xml).toContain('fish-%26-chips');
    expect(xml).toContain('<lastmod>2025-12-06T05:46:40+00:00</lastmod>');
    expect(xml.match(/<image:image>/g)).toHaveLength(2); // duplicate image listed once
    expect(xml).toContain('b&apos;s.jpg?x=1&amp;y=2');
    const r = await xsd(xml, 'sitemap');
    expect(r.errors).toEqual([]);
    expect(r.valid).toBe(true);
  });

  it('urlset without images omits the image namespace and is valid', async () => {
    const xml = urlsetXml([{ loc: `${O}/a`, images: [`${O}/x.webp`] }], false);
    expect(xml).not.toContain('image');
    expect((await xsd(xml, 'sitemap')).valid).toBe(true);
  });

  it('sitemap index is valid', async () => {
    const xml = sitemapIndexXml([
      { loc: `${O}${sitemapPath({ kind: 'type', name: 'post', chunk: 1 })}`, lastmod: 1_765_000_000 },
      { loc: `${O}${sitemapPath({ kind: 'tax', name: 'category', chunk: 1 })}` },
      { loc: `${O}${sitemapPath({ kind: 'authors' })}` },
    ]);
    const r = await xsd(xml, 'siteindex');
    expect(r.errors).toEqual([]);
  });

  it('the validator really rejects invalid documents', async () => {
    const bad = urlsetXml([{ loc: `${O}/a`, lastmod: 1 }], false).replace(
      /<lastmod>[^<]+<\/lastmod>/,
      '<lastmod>yesterday</lastmod>',
    );
    expect((await xsd(bad, 'sitemap')).valid).toBe(false);
    expect(
      (await xsd('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"/>', 'sitemap')).valid,
    ).toBe(false);
    expect((await xsd(urlsetXml([{ loc: '/relative' }], false), 'sitemap')).valid).toBe(false);
  });

  it('sitemap file names round-trip', () => {
    for (const f of [
      { kind: 'index' as const },
      { kind: 'authors' as const },
      { kind: 'type' as const, name: 'post', chunk: 3 },
      { kind: 'type' as const, name: 'tax', chunk: 1 },
      { kind: 'tax' as const, name: 'post_tag', chunk: 2 },
    ])
      expect(parseSitemapPath(sitemapPath(f))).toEqual(f);
    for (const p of [
      '/sitemap-post-0.xml',
      '/sitemap-Post-1.xml',
      '/sitemap-post.xml',
      '/sitemap-1.xml',
      '/x.xml',
    ])
      expect(parseSitemapPath(p)).toBeNull();
  });
});

// ── JSON-LD against schema.org ───────────────────────────────────────────────────────────

const vocab = JSON.parse(fixture('schemaorg/schemaorg-subset.json')) as {
  types: Record<string, string[]>;
  properties: Record<string, { d: string[]; r: string[] }>;
};
const LITERALS = new Set([
  'Text',
  'URL',
  'Date',
  'DateTime',
  'Time',
  'Number',
  'Integer',
  'Boolean',
  'CssSelectorType',
  'XPathType',
  'PronounceableText',
]);
/** Not schema.org terms but documented by Google for sitelinks search. */
const GOOGLE_EXTENSIONS = new Set(['query-input']);

function ancestors(t: string, out = new Set<string>()): Set<string> {
  if (out.has(t)) return out;
  out.add(t);
  for (const s of vocab.types[t] ?? []) ancestors(s, out);
  return out;
}
const isA = (t: string, range: string) => ancestors(t).has(range) || (range === 'Text' && t === 'URL');
const typesOf = (n: Record<string, unknown>) =>
  (Array.isArray(n['@type']) ? n['@type'] : [n['@type']]) as string[];

/** Returns a list of problems; empty means the graph conforms. */
function checkGraph(doc: Record<string, unknown>): string[] {
  const errs: string[] = [];
  if (doc['@context'] !== 'https://schema.org') errs.push('context');
  const graph = doc['@graph'] as Array<Record<string, unknown>>;
  const byId = new Map<string, Record<string, unknown>>();
  for (const n of graph) {
    const id = n['@id'] as string | undefined;
    if (id) {
      if (byId.has(id)) errs.push(`duplicate @id ${id}`);
      byId.set(id, n);
      if (!/^https?:\/\//.test(id)) errs.push(`relative @id ${id}`);
    }
  }
  const visit = (n: Record<string, unknown>, where: string) => {
    const ts = typesOf(n);
    for (const t of ts) if (!vocab.types[t]) errs.push(`${where}: unknown type ${t}`);
    for (const [k, v] of Object.entries(n)) {
      if (k.startsWith('@') || GOOGLE_EXTENSIONS.has(k)) continue;
      const prop = vocab.properties[k];
      if (!prop) {
        errs.push(`${where}: unknown property ${k}`);
        continue;
      }
      if (!ts.some((t) => prop.d.some((d) => isA(t, d))))
        errs.push(`${where}: ${k} not allowed on ${ts.join('/')}`);
      for (const val of Array.isArray(v) ? v : [v]) {
        if (val && typeof val === 'object') {
          const o = val as Record<string, unknown>;
          let target = o;
          if (!o['@type'] && o['@id']) {
            const r = byId.get(o['@id'] as string);
            if (!r) {
              errs.push(`${where}.${k}: dangling @id ${o['@id']}`);
              continue;
            }
            target = r;
          }
          const vt = typesOf(target);
          if (!vt.some((t) => prop.r.some((r) => isA(t, r))))
            errs.push(`${where}.${k}: ${vt} not in range ${prop.r}`);
          if (o['@type']) visit(o, `${where}.${k}`);
        } else {
          // schema.org's data model allows a URL wherever a Thing is expected, and a plain value where
          // a Quantity (Distance, Duration…) is expected; anything else needs a literal range.
          const ok =
            prop.r.some((r) => LITERALS.has(r)) ||
            (typeof val === 'string' && /^https?:\/\//.test(val) && prop.r.some((r) => r === 'Thing')) ||
            (typeof val === 'number' && prop.r.some((r) => isA(r, 'Quantity')));
          if (!ok) errs.push(`${where}.${k}: literal not allowed (range ${prop.r})`);
          if (typeof val === 'string' && prop.r.every((r) => r === 'URL') && !/^https?:\/\//.test(val))
            errs.push(`${where}.${k}: URL must be absolute (${val})`);
          if (
            typeof val === 'string' &&
            (k === 'datePublished' || k === 'dateModified' || k === 'uploadDate')
          ) {
            if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(val))
              errs.push(`${where}.${k}: not ISO 8601 (${val})`);
          }
        }
      }
    }
  };
  for (const n of graph) visit(n, typesOf(n).join('/'));
  return errs;
}

/** Google's required/recommended properties for the rich results we emit. */
function checkGoogle(doc: Record<string, unknown>): string[] {
  const errs: string[] = [];
  const graph = doc['@graph'] as Array<Record<string, unknown>>;
  const resolve = (v: unknown) => {
    const id = (v as { '@id'?: string })?.['@id'];
    return (id ? graph.find((n) => n['@id'] === id) : v) as Record<string, unknown> | undefined;
  };
  for (const n of graph) {
    const ts = typesOf(n);
    if (ts.some((t) => ['Article', 'BlogPosting', 'NewsArticle', 'TechArticle'].includes(t))) {
      if (!n.headline || String(n.headline).length > 110) errs.push('article headline');
      if (!n.datePublished) errs.push('article datePublished');
      const a = resolve(n.author);
      if (!a?.name) errs.push('article author.name');
      if (!resolve(n.publisher)?.name) errs.push('article publisher');
    }
    if (ts.includes('BreadcrumbList')) {
      const items = n.itemListElement as Array<Record<string, unknown>>;
      items.forEach((it, i) => {
        if (it.position !== i + 1 || !it.name || !it.item) errs.push(`breadcrumb ${i}`);
      });
    }
    if (ts.includes('FAQPage')) {
      for (const q of n.mainEntity as Array<Record<string, unknown>>) {
        if (q['@type'] !== 'Question' || !q.name || !(q.acceptedAnswer as Record<string, unknown>)?.text)
          errs.push('faq question');
      }
    }
    if (ts.includes('VideoObject') && (!n.name || !n.thumbnailUrl || !n.uploadDate)) errs.push('video');
    if (ts.includes('Organization') && n.logo && !(n.logo as Record<string, unknown>).url) errs.push('logo');
    if (ts.includes('WebSite')) {
      const pa = n.potentialAction as Record<string, unknown>;
      const tpl = (pa.target as Record<string, unknown>).urlTemplate as string;
      if (!tpl.includes('{search_term_string}') || pa['query-input'] !== 'required name=search_term_string')
        errs.push('search action');
    }
  }
  return errs;
}

const O = 'https://blog.example';
const site = (over: Partial<SeoSite> = {}): SeoSite => ({
  origin: O,
  name: 'Field Notes',
  tagline: 'Notes from the field',
  locale: 'en',
  seo: SeoSettings.parse({ social: { twitterSite: '@fieldnotes' } }),
  logo: { url: '/m/logo.png', width: 320, height: 80 },
  socialImage: null,
  sameAs: ['https://x.com/fieldnotes'],
  mediaBase: '/m/',
  ...over,
});
const basePage = (over: Partial<SeoPage>): SeoPage => ({
  kind: 'single',
  path: '/hello',
  page: 1,
  pages: 1,
  name: 'Hello',
  template: 'single',
  fallbackDescription: 'A post.',
  image: null,
  lang: 'en',
  breadcrumbs: [{ name: 'Home', url: '/' }],
  ...over,
});
const graphOf = (jsonLd: string | null | undefined) => JSON.parse(jsonLd!) as Record<string, unknown>;

describe('JSON-LD graph conforms to schema.org', () => {
  const pages: Array<[string, SeoSite, SeoPage]> = [
    [
      'blog post with author, image, FAQ, video, tags',
      site(),
      basePage({
        postType: 'post',
        publishedAt: 1_765_000_000,
        modifiedAt: 1_765_100_000,
        image: { url: '/m/hero-1200.webp', width: 1200, height: 630, alt: 'Hero' },
        breadcrumbs: [
          { name: 'Home', url: '/' },
          { name: 'News', url: '/category/news' },
          { name: 'Hello', url: '/hello' },
        ],
        article: {
          author: { name: 'Ada', url: '/author/ada', description: 'Writer' },
          section: 'News',
          tags: ['field', 'notes'],
          wordCount: 812,
        },
        faq: [{ q: 'Why?', a: 'Because.' }],
        videos: [
          { provider: 'youtube', id: 'dQw4w9WgXcQ', title: 'Clip' },
          { provider: 'vimeo', id: '123', title: 'Other' },
        ],
      }),
    ],
    [
      'about page (page-like schema type)',
      site({ seo: SeoSettings.parse({ entity: { kind: 'person', name: 'Ada' } }) }),
      basePage({ path: '/about', postType: 'page', row: row({ schemaType: 'AboutPage' }) }),
    ],
    [
      'front page listing posts',
      site(),
      basePage({
        kind: 'home',
        path: '/',
        template: 'home',
        breadcrumbs: [{ name: 'Home', url: '/' }],
        items: [
          { url: '/a', name: 'A' },
          { url: '/b', name: 'B' },
        ],
      }),
    ],
    [
      'term archive page 2',
      site(),
      basePage({
        kind: 'archive',
        path: '/category/news/page/2',
        template: 'archive',
        taxonomy: 'category',
        name: 'News',
        page: 2,
        pages: 3,
        breadcrumbs: [
          { name: 'Home', url: '/' },
          { name: 'News', url: '/category/news' },
        ],
      }),
    ],
    [
      'author profile',
      site(),
      basePage({
        kind: 'author',
        path: '/author/ada',
        template: 'archive',
        name: 'Ada',
        person: { name: 'Ada', url: `${O}/author/ada`, description: 'Writer' },
      }),
    ],
    ['search', site(), basePage({ kind: 'search', path: '/search', template: 'search', query: 'kites' })],
  ];

  for (const [name, s, p] of pages) {
    it(name, () => {
      const head = buildHead(s, p);
      const g = graphOf(head.jsonLd);
      expect(checkGraph(g)).toEqual([]);
      expect(checkGoogle(g)).toEqual([]);
    });
  }

  it('the checker rejects non-conforming graphs', () => {
    const errs = checkGraph({
      '@context': 'https://schema.org',
      '@graph': [
        { '@type': 'Organization', '@id': `${O}/#o`, name: 'x', headline: 'not an org property' },
        {
          '@type': 'WebPage',
          '@id': `${O}/#p`,
          isPartOf: { '@id': `${O}/#missing` },
          author: { '@id': `${O}/#o` },
        },
        { '@type': 'Article', '@id': `${O}/#a`, datePublished: '11 Dec 2026', image: 'relative.png' },
        { '@type': 'Blogpost', '@id': `${O}/#a` },
      ],
    });
    expect(errs).toEqual(
      expect.arrayContaining([
        `duplicate @id ${O}/#a`,
        'Organization: headline not allowed on Organization',
        `WebPage.isPartOf: dangling @id ${O}/#missing`,
        'Article.datePublished: not ISO 8601 (11 Dec 2026)',
        'Blogpost: unknown type Blogpost',
      ]),
    );
  });

  it('blog post graph has the expected nodes and links', () => {
    const head = buildHead(site(), pages[0]![2]);
    const graph = graphOf(head.jsonLd)['@graph'] as Array<Record<string, unknown>>;
    const types = graph.map((n) => n['@type']);
    expect(types).toEqual([
      'WebSite',
      'Organization',
      'ImageObject',
      'BreadcrumbList',
      ['WebPage', 'FAQPage'],
      'Person',
      'BlogPosting',
      'VideoObject', // Vimeo skipped (no thumbnail without an API call)
    ]);
    const article = graph.find((n) => n['@type'] === 'BlogPosting')!;
    expect(article.author).toEqual({ '@id': `${O}/author/ada#person` });
    expect(article.mainEntityOfPage).toEqual({ '@id': `${O}/hello#webpage` });
    expect(article.datePublished).toBe('2025-12-06T05:46:40Z');
    expect(article.keywords).toEqual(['field', 'notes']);
  });

  it('script content cannot break out of the element', () => {
    const g = buildGraph({
      ...({} as GraphInput),
      origin: O,
      site: { name: '</script><script>alert(1)</script>', description: '', lang: 'en' },
      publisher: { kind: 'organization', name: 'x & y', logo: null, sameAs: [] },
      page: {
        kind: 'home',
        url: `${O}/`,
        name: 'a\u2028b',
        description: '',
        lang: 'en',
        image: null,
        breadcrumbs: [],
      },
    });
    const s = serializeGraph(g);
    expect(s).not.toMatch(/[<>&\u2028]/);
    expect(JSON.parse(s)['@graph'][0].name).toBe('</script><script>alert(1)</script>');
  });
});

function row(over: Partial<NonNullable<SeoPage['row']>>): NonNullable<SeoPage['row']> {
  return {
    title: null,
    description: null,
    canonical: null,
    robots: null,
    primaryTermId: null,
    schemaType: null,
    breadcrumbTitle: null,
    og: null,
    twitter: null,
    oKey: null,
    oW: null,
    oH: null,
    oAlt: null,
    oVariants: null,
    ...over,
  };
}

// ── head meta ────────────────────────────────────────────────────────────────────────────

describe('SEO head', () => {
  it('title templates, separators and paging', () => {
    const v = { sitename: 'Site', sep: '–' };
    expect(renderTitle('%title% %sep% %sitename%', { ...v, title: 'Post' })).toBe('Post – Site');
    expect(renderTitle('%sitename% %sep% %tagline%', { ...v, tagline: '' })).toBe('Site');
    expect(renderTitle('%title% %page% %sep% %sitename%', { ...v, title: 'News', page: 2, pages: 5 })).toBe(
      'News – Page 2 of 5 – Site',
    );
    expect(renderTitle('%title% %page% %sep% %sitename%', { ...v, title: 'News', page: 1 })).toBe(
      'News – Site',
    );
    expect(renderTitle('%sep% %title% %sep%', { ...v, title: '' })).toBe('Site');
    expect(SeoSettings.safeParse({ titles: { single: '%nope% %title%' } }).success).toBe(false);
    expect(SeoSettings.safeParse({ titles: { single: '<b>%title%</b>' } }).success).toBe(false);
  });

  it('robots directives', () => {
    expect(robotsContent(null)).toBe(
      'index, follow, max-snippet:-1, max-image-preview:large, max-video-preview:-1',
    );
    expect(robotsContent({ index: false, follow: false })).toBe('noindex, nofollow');
    expect(robotsContent(null, true)).toBe('noindex, follow');
    expect(robotsContent({ maxSnippet: 50, maxImagePreview: 'standard', noarchive: true })).toBe(
      'index, follow, max-snippet:50, max-image-preview:standard, max-video-preview:-1, noarchive',
    );
  });

  it('per-type noindex, overrides, OG/X, hreflang and verification', () => {
    const s = site({
      seo: SeoSettings.parse({
        types: { product: { noindex: true } },
        verification: { google: 'abc123', bing: 'B1' },
        social: { twitterSite: '@fieldnotes' },
      }),
    });
    const product = buildHead(s, basePage({ postType: 'product', path: '/products/kite' }));
    expect(product.robots).toBe('noindex, follow');

    const post = buildHead(
      s,
      basePage({
        postType: 'post',
        publishedAt: 1_765_000_000,
        image: { url: '/m/a.webp', width: 1200, height: 630, alt: 'Alt' },
        row: row({
          title: 'Custom %sep% %sitename%',
          description: 'Custom description',
          canonical: 'https://other.example/x',
          og: JSON.stringify({ title: 'OG title' }),
          twitter: JSON.stringify({ description: 'X text' }),
        }),
        article: { author: null, section: 'News', tags: ['t'], wordCount: 10 },
        translations: [
          { locale: null, path: '/hello' },
          { locale: 'fr', path: '/fr/bonjour' },
        ],
      }),
    );
    expect(post.title).toBe('Custom – Field Notes');
    expect(post.description).toBe('Custom description');
    expect(post.canonical).toBe('https://other.example/x');
    expect(post.og).toMatchObject({
      type: 'article',
      title: 'OG title',
      url: 'https://other.example/x',
      locale: 'en_US',
      image: { url: `${O}/m/a.webp`, width: 1200, height: 630, alt: 'Alt' },
      article: { section: 'News', tags: ['t'] },
    });
    expect(post.twitter).toMatchObject({
      card: 'summary_large_image',
      site: '@fieldnotes',
      description: 'X text',
    });
    expect(post.alternates).toEqual([
      { hreflang: 'en', href: `${O}/hello` },
      { hreflang: 'fr', href: `${O}/fr/bonjour` },
      { hreflang: 'x-default', href: `${O}/hello` },
    ]);
    expect(post.verification).toEqual([]); // only on the home page
    const home = buildHead(s, basePage({ kind: 'home', path: '/', template: 'home' }));
    expect(home.verification).toEqual([
      { name: 'google-site-verification', content: 'abc123' },
      { name: 'msvalidate.01', content: 'B1' },
    ]);
    expect(home.title).toBe('Field Notes – Notes from the field');
    expect(home.og?.type).toBe('website');
    expect(home.twitter?.card).toBe('summary');

    const nf = buildHead(s, basePage({ kind: '404', template: 'notFound' }));
    expect(nf).toMatchObject({
      canonical: null,
      robots: 'noindex, follow',
      title: 'Page not found – Field Notes',
    });
    expect(nf.jsonLd).toBeUndefined();
  });

  it('share image picks a ≥1200px WebP variant, never AVIF', () => {
    const variants = JSON.stringify([
      { w: 800, h: 420, fmt: 'avif', key: 'a-800.avif' },
      { w: 800, h: 420, fmt: 'webp', key: 'a-800.webp' },
      { w: 1600, h: 840, fmt: 'webp', key: 'a-1600.webp' },
      { w: 2400, h: null, fmt: 'webp', key: 'a-2400.webp' },
    ]);
    expect(shareImage({ key: 'a.jpg', w: 3000, h: 1575, alt: 'x', variants }, '/m/')).toEqual({
      url: '/m/a-1600.webp',
      width: 1600,
      height: 840,
      alt: 'x',
    });
    expect(shareImage({ key: 'a.jpg', w: 600, h: 300, alt: null, variants: null }, '/m/')).toEqual({
      url: '/m/a.jpg',
      width: 600,
      height: 300,
      alt: '',
    });
    expect(shareImage({ key: 'a.avif', w: 600, h: 300, alt: null, variants: null }, '/m/')).toBeNull();
  });
});

// ── redirect matrix ──────────────────────────────────────────────────────────────────────

describe('redirect matching matrix', () => {
  const R = (id: number, source: string, target: string | null, status = 301): RedirectRule => ({
    id,
    source,
    target,
    status,
  });
  const regex = [
    R(10, '^/blog/(\\d{4})/(\\d{2})/([a-z0-9-]+)$', '/$3', 301),
    R(11, '^/shop/.*$', 'https://shop.example/', 302),
    R(12, '^/gone-.*$', null, 410),
  ];
  const cases: Array<[string, RedirectRule | null, RedirectRule | null, ReturnType<typeof matchRedirect>]> = [
    ['/old', R(1, '/old', '/new'), null, { id: 1, status: 301, location: '/new' }],
    ['/old', R(1, '/old', '/new', 302), null, { id: 1, status: 302, location: '/new' }],
    ['/old', R(1, '/old', '/new', 307), null, { id: 1, status: 307, location: '/new' }],
    ['/old', R(1, '/old', '/new', 308), null, { id: 1, status: 308, location: '/new' }],
    [
      '/old',
      R(1, '/old', 'https://x.example/y?z=1', 301),
      null,
      { id: 1, status: 301, location: 'https://x.example/y?z=1' },
    ],
    ['/old', R(1, '/old', null, 410), null, { id: 1, status: 410, location: null }],
    ['/old', R(1, '/old', null, 301), null, { id: 1, status: 410, location: null }], // no target = gone
    ['/old', R(1, '/old', '/x', 999), null, { id: 1, status: 301, location: '/x' }], // unknown status → 301
    // exact beats prefix
    [
      '/docs/a',
      R(1, '/docs/a', '/exact'),
      R(2, '/docs', '/manual'),
      { id: 1, status: 301, location: '/exact' },
    ],
    // prefix keeps the remainder
    ['/docs/a/b', null, R(2, '/docs', '/manual'), { id: 2, status: 301, location: '/manual/a/b' }],
    ['/docs/a', null, R(2, '/docs', null, 410), { id: 2, status: 410, location: null }],
    // regex with captures, external target, 410
    ['/blog/2024/05/my-post', null, null, { id: 10, status: 301, location: '/my-post' }],
    ['/shop/anything/here', null, null, { id: 11, status: 302, location: 'https://shop.example/' }],
    ['/gone-forever', null, null, { id: 12, status: 410, location: null }],
    ['/blog/24/05/my-post', null, null, null],
    ['/nothing', null, null, null],
  ];
  it.each(cases)('%s', (path, exact, prefix, want) => {
    expect(matchRedirect(path, exact, prefix, regex)).toEqual(want);
  });

  it('refuses slow or invalid regexes', () => {
    expect(regexProblem('^/blog/(\\d+)/(.*)$')).toBeNull();
    expect(regexProblem('^/(foo|bar)?/x$')).toBeNull();
    expect(regexProblem('^/(a+)+$')).toMatch(/Nested/);
    expect(regexProblem('^/(\\w*)*$')).toMatch(/Nested/);
    expect(regexProblem('^/(a|aa){2,}$')).toMatch(/Nested/);
    expect(regexProblem('^/((ab)+)+$')).toMatch(/Nested/);
    expect(regexProblem('^/(x)\\1$')).toMatch(/Backreferences/);
    expect(regexProblem('^/(?<=a)b$')).toMatch(/Lookbehind/);
    expect(regexProblem('.*a.*b.*c')).toMatch(/at most two/);
    expect(regexProblem('^/[a-z+$')).toMatch(/Invalid/);
    expect(regexProblem(`^/${'a'.repeat(400)}$`)).toMatch(/too long/);
  });

  it('normalizes targets', () => {
    expect(normalizeTarget('/new/')).toEqual({ ok: '/new' });
    expect(normalizeTarget('/new//page/?a=1#top')).toEqual({ ok: '/new/page?a=1#top' });
    expect(normalizeTarget('https://Example.com/a b')).toEqual({ ok: 'https://example.com/a%20b' });
    expect(normalizeTarget('//evil.example/x')).toHaveProperty('error');
    expect(normalizeTarget('javascript:alert(1)')).toHaveProperty('error');
    expect(normalizeTarget('https://u:p@x.example/')).toHaveProperty('error');
    expect(normalizeTarget('/../etc')).toHaveProperty('error');
  });
});
