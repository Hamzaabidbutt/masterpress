/**
 * Phase 4 SEO, end to end through the Worker: head tags and JSON-LD on real pages, SEO settings,
 * sitemaps / robots.txt / llms.txt / IndexNow key served through the cached document pipeline, the
 * redirect manager and its matrix on live requests, the batched 404 monitor and redirect hit counter,
 * term SEO and link suggestions.
 */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { nightly } from '../../worker/src/cron/index';
import worker from '../../worker/src/index';
import { docKey } from '../../worker/src/seo/documents';
import { flushIndexNow, INDEXNOW_ENDPOINT } from '../../worker/src/seo/indexnow';
import { hitMonitor } from '../../worker/src/seo/monitor';
import { signUp } from './users';

type Client = Awaited<ReturnType<typeof signUp>>['client'];
let root: Client;
let editor: Client;
let author: Client;
let siteId: number;
let otherId: number;
let news: number;
const HOST = 'seo.test';
const O = `https://${HOST}`;

const para = (t: string) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] });
const doc = (...nodes: unknown[]) => ({
  type: 'doc',
  content: nodes.map((n) => (typeof n === 'string' ? para(n) : n)),
});

async function fetchOnce(path: string, init: RequestInit = {}, host = HOST) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://${host}${path}`, { redirect: 'manual', ...init }) as Request<
      unknown,
      IncomingRequestCfProperties
    >,
    env,
    ctx,
  );
  const body = await res.text();
  await waitOnExecutionContext(ctx);
  return { res, body };
}
/** Fresh public response (a stale edge copy is refreshed in the background, then fetched again). */
async function page(path: string, init: RequestInit = {}) {
  const first = await fetchOnce(path, init);
  return first.res.headers.get('x-mp-cache')?.includes('STALE') ? fetchOnce(path, init) : first;
}
const jsonLd = (html: string) => {
  const m = /<script type="application\/ld\+json">(.*?)<\/script>/.exec(html);
  return m ? (JSON.parse(m[1]!) as { '@graph': Array<Record<string, unknown>> }) : null;
};
const meta = (html: string, attr: 'name' | 'property', key: string) =>
  new RegExp(`<meta ${attr}="${key.replace(/[.:]/g, '\\$&')}" content="([^"]*)">`).exec(html)?.[1] ?? null;

async function publish(title: string, extra: Record<string, unknown> = {}) {
  const r = await root.json<{ post: { id: number; path: string } }>('POST', '/api/v1/site/posts', {
    type: 'post',
    title,
    status: 'published',
    content: doc(`Body of ${title}.`),
    ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.post;
}

interface SeoSettingsBody {
  settings: Record<string, unknown> & { indexNow: { enabled: boolean; key: string | null } };
}
async function putSettings(patch: Record<string, unknown>) {
  const cur = await root.json<SeoSettingsBody>('GET', '/api/v1/site/seo/settings');
  const r = await root.json<SeoSettingsBody>('PUT', '/api/v1/site/seo/settings', {
    ...cur.body.settings,
    ...patch,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.settings;
}

beforeAll(async () => {
  root = (await signUp({ email: 'root-seo@example.com', isSuperadmin: true })).client;
  siteId = (
    await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
      name: 'Seo Site',
      handle: 'seo',
      primaryHostname: HOST,
    })
  ).body.site.id;
  otherId = (
    await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
      name: 'Seo Other',
      handle: 'seo-other',
      primaryHostname: 'seo-other.test',
    })
  ).body.site.id;
  root.site = siteId;
  editor = (await signUp({ email: 'seo-editor@example.com', siteId, role: 'editor' })).client;
  editor.site = siteId;
  author = (await signUp({ email: 'seo-author@example.com', siteId, role: 'author' })).client;
  author.site = siteId;
  news = (
    await root.json<{ term: { id: number } }>('POST', '/api/v1/site/terms', {
      taxonomy: 'category',
      name: 'News',
    })
  ).body.term.id;
});

describe('SEO head on rendered pages', () => {
  it('single post: title, description, robots, canonical, OG/X and a JSON-LD graph', async () => {
    const p = await publish('Kite Flying Basics', {
      termIds: [news],
      excerpt: 'How to fly a kite on a windy day.',
      content: doc(
        'Wind matters.',
        {
          type: 'image',
          attrs: { src: 'https://cdn.example/kite.jpg', alt: 'A kite', width: 800, height: 600 },
        },
        {
          type: 'faq',
          content: [
            { type: 'faqItem', attrs: { question: 'Best wind?' }, content: [para('Steady 10 to 20 km/h.')] },
          ],
        },
        { type: 'embed', attrs: { provider: 'youtube', id: 'dQw4w9WgXcQ', title: 'Launching a kite' } },
      ),
      seo: { focusKeywords: ['kite'], og: { title: 'Fly a kite!' }, twitter: { description: 'Kites 101' } },
    });
    const { res, body } = await page(p.path);
    expect(res.status).toBe(200);
    expect(body).toContain('<title>Kite Flying Basics – Seo Site</title>');
    expect(meta(body, 'name', 'description')).toBe('How to fly a kite on a windy day.');
    expect(meta(body, 'name', 'robots')).toBe(
      'index, follow, max-snippet:-1, max-image-preview:large, max-video-preview:-1',
    );
    expect(body).toContain(`<link rel="canonical" href="${O}${p.path}">`);
    expect(meta(body, 'property', 'og:type')).toBe('article');
    expect(meta(body, 'property', 'og:title')).toBe('Fly a kite!');
    expect(meta(body, 'property', 'og:locale')).toBe('en_US');
    expect(meta(body, 'property', 'article:section')).toBe('News');
    expect(meta(body, 'name', 'twitter:card')).toBe('summary');
    expect(meta(body, 'name', 'twitter:description')).toBe('Kites 101');
    // CSP still forbids scripts: the JSON-LD block is data, not script.
    expect(res.headers.get('content-security-policy')).toMatch(/script-src ('none'|'sha256-)/);

    const g = jsonLd(body)!;
    const types = g['@graph'].map((n) => n['@type']);
    expect(types).toEqual(
      expect.arrayContaining([
        'WebSite',
        'Organization',
        'BreadcrumbList',
        ['WebPage', 'FAQPage'],
        'BlogPosting',
        'VideoObject',
      ]),
    );
    const crumbs = g['@graph'].find((n) => n['@type'] === 'BreadcrumbList')!.itemListElement as Array<{
      name: string;
      item: string;
    }>;
    expect(crumbs.map((c) => c.name)).toEqual(['Home', 'News', 'Kite Flying Basics']);
    const faqPage = g['@graph'].find((n) => Array.isArray(n['@type']))!;
    expect(faqPage.mainEntity).toEqual([
      {
        '@type': 'Question',
        name: 'Best wind?',
        acceptedAnswer: { '@type': 'Answer', text: 'Steady 10 to 20 km/h.' },
      },
    ]);
  });

  it('hreflang links translations, with x-default on the default-language version', async () => {
    const en = await publish('Hello World');
    const fr = await publish('Bonjour le monde', { locale: 'fr', translationGroup: en.id });
    await root.json('PUT', `/api/v1/site/posts/${en.id}`, {
      type: 'post',
      title: 'Hello World',
      status: 'published',
      content: doc('Hi.'),
      translationGroup: en.id,
    });
    expect(fr.path).toBe('/fr/bonjour-le-monde');
    const { body } = await page(fr.path);
    expect(body).toContain('<html lang="fr">');
    expect(body).toContain(`<link rel="alternate" hreflang="en" href="${O}${en.path}">`);
    expect(body).toContain(`<link rel="alternate" hreflang="fr" href="${O}${fr.path}">`);
    expect(body).toContain(`<link rel="alternate" hreflang="x-default" href="${O}${en.path}">`);
    expect(meta(body, 'property', 'og:locale')).toBe('fr_FR');
  });

  it('per-post noindex and canonical overrides', async () => {
    const p = await publish('Hidden Draft Notes', {
      seo: { robots: { index: false, follow: true }, canonical: 'https://elsewhere.example/notes' },
    });
    const { body } = await page(p.path);
    expect(meta(body, 'name', 'robots')).toBe('noindex, follow');
    expect(body).toContain('<link rel="canonical" href="https://elsewhere.example/notes">');
  });

  it('search and 404 pages are noindex; 404s carry no canonical or graph', async () => {
    const s = await page('/search?q=kite');
    expect(meta(s.body, 'name', 'robots')).toBe('noindex, follow');
    expect(jsonLd(s.body)!['@graph'].some((n) => n['@type'] === 'SearchResultsPage')).toBe(true);
    const nf = await page('/no-such-page-here');
    expect(nf.res.status).toBe(404);
    expect(meta(nf.body, 'name', 'robots')).toBe('noindex, follow');
    expect(nf.body).not.toContain('rel="canonical"');
    expect(jsonLd(nf.body)).toBeNull();
  });
});

describe('SEO settings', () => {
  it('only SEO managers (editors and up) can read or change them; saves bump the generation and are audited', async () => {
    expect((await author.json('GET', '/api/v1/site/seo/settings')).status).toBe(403);
    expect((await author.json('GET', '/api/v1/site/redirects')).status).toBe(403);
    expect((await author.json('GET', '/api/v1/site/seo/404s')).status).toBe(403);
    expect((await editor.json('GET', '/api/v1/site/seo/settings')).status).toBe(200);
    const before = (await env.DB.prepare('SELECT render_generation g FROM sites WHERE id = ?')
      .bind(siteId)
      .first<{
        g: number;
      }>())!.g;
    await putSettings({
      separator: '|',
      titles: {
        single: '%title% %sep% %sitename%',
        home: '%sitename%',
        archive: '%title% %page% %sep% %sitename%',
        search: 'Search %sep% %sitename%',
        notFound: 'Missing %sep% %sitename%',
      },
      verification: { google: 'gv-123', bing: '', yandex: '', pinterest: '' },
      social: { imageId: null, twitterSite: '@seosite' },
    });
    const after = (await env.DB.prepare('SELECT render_generation g FROM sites WHERE id = ?')
      .bind(siteId)
      .first<{
        g: number;
      }>())!.g;
    expect(after).toBe(before + 1);
    const audits = await env.DB.prepare(
      "SELECT count(*) n FROM audit_log WHERE site_id = ? AND action = 'seo.settings'",
    )
      .bind(siteId)
      .first<{ n: number }>();
    expect(audits!.n).toBe(1);

    const home = await page('/');
    expect(home.body).toContain('<title>Seo Site</title>');
    expect(meta(home.body, 'name', 'google-site-verification')).toBe('gv-123');
    expect(meta(home.body, 'name', 'twitter:site')).toBe('@seosite');

    const bad = await root.json('PUT', '/api/v1/site/seo/settings', { titles: { single: '%oops%' } });
    expect(bad.status).toBe(400);
    const badRobots = await root.json('PUT', '/api/v1/site/seo/settings', { robotsTxt: '<script>' });
    expect(badRobots.status).toBe(400);
    const badMedia = await root.json('PUT', '/api/v1/site/seo/settings', { social: { imageId: 999999 } });
    expect(badMedia.status).toBe(422);
  });

  it('per-type noindex removes the type from sitemaps and marks its pages noindex', async () => {
    const pg = await root.json<{ post: { path: string } }>('POST', '/api/v1/site/posts', {
      type: 'page',
      title: 'About Us',
      status: 'published',
      content: doc('About.'),
    });
    expect(meta((await page(pg.body.post.path)).body, 'name', 'robots')).toMatch(/^index/);
    await putSettings({ types: { page: { noindex: true } } });
    expect(meta((await page(pg.body.post.path)).body, 'name', 'robots')).toBe('noindex, follow');
    const idx = await page('/sitemap.xml');
    expect(idx.body).not.toContain('sitemap-page-1.xml');
    // The home page then lives in the post sitemap.
    expect((await page('/sitemap-post-1.xml')).body).toContain(`<loc>${O}/</loc>`);
    await putSettings({ types: {} });
  });
});

describe('sitemaps, robots.txt, llms.txt, IndexNow key', () => {
  it('sitemap index and chunks list exactly the indexable URLs, cached until content changes', async () => {
    const idx = await page('/sitemap.xml');
    expect(idx.res.status).toBe(200);
    expect(idx.res.headers.get('content-type')).toBe('application/xml; charset=utf-8');
    expect(idx.body).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?>\n<sitemapindex /);
    for (const f of [
      'sitemap-post-1.xml',
      'sitemap-page-1.xml',
      'sitemap-tax-category-1.xml',
      'sitemap-authors.xml',
    ])
      expect(idx.body).toContain(`<loc>${O}/${f}</loc>`);

    const posts = await page('/sitemap-post-1.xml');
    expect(posts.body).toContain(`<loc>${O}/kite-flying-basics</loc>`);
    expect(posts.body).toContain('<image:loc>https://cdn.example/kite.jpg</image:loc>');
    expect(posts.body).toContain(`<loc>${O}/fr/bonjour-le-monde</loc>`);
    expect(posts.body).not.toContain('hidden-draft-notes'); // noindex + foreign canonical
    expect(posts.body).toMatch(/<lastmod>\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00<\/lastmod>/);
    const pages = await page('/sitemap-page-1.xml');
    expect(pages.body).toContain(`<loc>${O}/</loc>`);
    expect(pages.body).toContain(`<loc>${O}/about-us</loc>`);
    expect((await page('/sitemap-tax-category-1.xml')).body).toContain(`<loc>${O}/category/news</loc>`);
    expect((await page('/sitemap-authors.xml')).body).toMatch(
      /<loc>https:\/\/seo\.test\/author\/[a-z0-9-]+<\/loc>/,
    );

    // Out-of-range chunks and unknown types are 404s.
    expect((await page('/sitemap-post-2.xml')).res.status).toBe(404);
    expect((await page('/sitemap-nope-1.xml')).res.status).toBe(404);

    // Second request is an edge hit (no D1); the stored copy lives under docs/.
    expect((await fetchOnce('/sitemap-post-1.xml')).res.headers.get('x-mp-cache')).toBe('HIT');
    expect(await env.STORE.head(docKey(siteId, '/sitemap-post-1.xml'))).not.toBeNull();

    // Publishing makes it stale, then fresh with the new URL.
    await publish('Brand New Post');
    const stale = await fetchOnce('/sitemap-post-1.xml');
    expect(stale.res.headers.get('x-mp-cache')).toBe('UPDATED');
    expect((await fetchOnce('/sitemap-post-1.xml')).body).toContain(`<loc>${O}/brand-new-post</loc>`);
  });

  it('robots.txt carries custom rules and the sitemap; llms.txt lists content', async () => {
    await putSettings({ robotsTxt: 'User-agent: GPTBot\nDisallow: /private' });
    const r = await page('/robots.txt');
    expect(r.body).toBe(
      `User-agent: *\nAllow: /\nDisallow: /search\nDisallow: /_mp/\n\nUser-agent: GPTBot\nDisallow: /private\n\nSitemap: ${O}/sitemap.xml\n`,
    );
    const l = await page('/llms.txt');
    expect(l.res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(l.body).toMatch(/^# Seo Site\n/);
    expect(l.body).toContain(
      `- [Kite Flying Basics](${O}/kite-flying-basics): How to fly a kite on a windy day.`,
    );
    expect(l.body).not.toContain('Hidden Draft Notes');

    await putSettings({ sitemap: { enabled: false, images: true }, llms: { enabled: false, summary: '' } });
    expect((await page('/robots.txt')).body).not.toContain('Sitemap:');
    expect((await page('/sitemap.xml')).res.status).toBe(404);
    expect((await page('/llms.txt')).res.status).toBe(404);
    await putSettings({ sitemap: { enabled: true, images: true }, llms: { enabled: true, summary: '' } });
  });

  it('IndexNow key is generated by the server and served at /<key>.txt', async () => {
    const s = await putSettings({ indexNow: { enabled: true, key: 'f'.repeat(32) } });
    expect(s.indexNow.key).toMatch(/^[a-f0-9]{32}$/);
    expect(s.indexNow.key).not.toBe('f'.repeat(32)); // the client cannot choose it
    const k = await page(`/${s.indexNow.key}.txt`);
    expect(k.res.status).toBe(200);
    expect(k.body).toBe(s.indexNow.key);
    expect((await page(`/${'0'.repeat(32)}.txt`)).res.status).toBe(404);
    // Keeps the key across saves.
    expect((await putSettings({})).indexNow.key).toBe(s.indexNow.key);
  });
});

describe('redirect manager', () => {
  const create = (body: Record<string, unknown>) =>
    root.json<{ redirect: { id: number; source: string; target: string | null } }>(
      'POST',
      '/api/v1/site/redirects',
      body,
    );

  it('redirect matrix on live requests: exact, prefix, regex, every status', async () => {
    const rules: Array<[Record<string, unknown>, string, number, string | null]> = [
      [{ source: '/old-301', target: '/kite-flying-basics' }, '/old-301', 301, '/kite-flying-basics'],
      [
        { source: '/old-302', target: '/kite-flying-basics', status: 302 },
        '/old-302',
        302,
        '/kite-flying-basics',
      ],
      [
        { source: '/old-307', target: '/kite-flying-basics', status: 307 },
        '/old-307',
        307,
        '/kite-flying-basics',
      ],
      [
        { source: '/old-308', target: '/kite-flying-basics', status: 308 },
        '/old-308',
        308,
        '/kite-flying-basics',
      ],
      [{ source: '/retired', status: 410 }, '/retired', 410, null],
      [
        { source: `${O}/pasted-url/`, target: 'https://example.org/away' },
        '/pasted-url',
        301,
        'https://example.org/away',
      ],
      [
        { source: '/docs', match: 'prefix', target: '/manual' },
        '/docs/install/linux',
        301,
        '/manual/install/linux',
      ],
      [
        { source: '^/blog/\\d{4}/\\d{2}/([a-z0-9-]+)$', match: 'regex', target: '/$1' },
        '/blog/2019/04/kite-flying-basics',
        301,
        '/kite-flying-basics',
      ],
      [
        { source: '^/shop(/.*)?$', match: 'regex', target: 'https://shop.example/', status: 302 },
        '/shop/a/b',
        302,
        'https://shop.example/',
      ],
    ];
    for (const [body, path, status, location] of rules) {
      const c = await create(body);
      expect(c.status, JSON.stringify(c.body)).toBe(201);
      const r = await page(path);
      expect(r.res.status, path).toBe(status);
      expect(r.res.headers.get('location'), path).toBe(location);
      expect(r.res.headers.get('x-mp-rid')).toBeNull(); // internal header never leaks
    }
    // Exact beats prefix; paths that match nothing are 404s.
    await create({ source: '/docs/special', target: '/about-us' });
    expect((await page('/docs/special')).res.headers.get('location')).toBe('/about-us');
    expect((await page('/blog/19/04/x')).res.status).toBe(404);
    // Audited.
    const n = await env.DB.prepare(
      "SELECT count(*) n FROM audit_log WHERE site_id = ? AND action = 'redirect.create'",
    )
      .bind(siteId)
      .first<{ n: number }>();
    expect(n!.n).toBe(10);
  });

  it('published content always wins over a redirect; edits apply immediately', async () => {
    const c = await create({ source: '/later-post', target: '/kite-flying-basics' });
    expect((await page('/later-post')).res.status).toBe(301);
    await publish('Later Post');
    expect((await page('/later-post')).res.status).toBe(200);

    const r = await create({ source: '/moving', target: '/a' });
    expect((await page('/moving')).res.headers.get('location')).toBe('/a');
    const u = await root.json('PUT', `/api/v1/site/redirects/${r.body.redirect.id}`, {
      source: '/moving',
      target: '/b',
      status: 308,
    });
    expect(u.status).toBe(200);
    const after = await page('/moving');
    expect([after.res.status, after.res.headers.get('location')]).toEqual([308, '/b']);
    await root.json('PUT', `/api/v1/site/redirects/${r.body.redirect.id}`, {
      source: '/moving',
      target: '/b',
      active: false,
    });
    expect((await page('/moving')).res.status).toBe(404);
    expect((await root.json('DELETE', `/api/v1/site/redirects/${c.body.redirect.id}`)).status).toBe(200);
    expect((await root.json('DELETE', `/api/v1/site/redirects/${c.body.redirect.id}`)).status).toBe(404);
  });

  it('validation: loops, self-targets, duplicates, live sources, unsafe regexes', async () => {
    const cases: Array<[Record<string, unknown>, number, RegExp]> = [
      [{ source: '/self', target: '/self/' }, 422, /itself/],
      [{ source: '/pre', match: 'prefix', target: '/pre/inner' }, 422, /loop/],
      [{ source: '/', target: '/x' }, 422, /home page/],
      [{ source: 'no-slash', target: '/x' }, 422, /path/],
      [{ source: '/x1', target: 'javascript:alert(1)' }, 422, /Target/],
      [{ source: '/x2', target: '//evil.example' }, 422, /Target/],
      [{ source: '/x3' }, 422, /where the redirect goes/],
      [{ source: '/old-301', target: '/elsewhere' }, 409, /already exists/],
      [{ source: '/kite-flying-basics', target: '/x' }, 409, /published post/],
      [{ source: '/category/news', target: '/x' }, 409, /published term/],
      [{ source: '^/(a+)+$', match: 'regex', target: '/x' }, 422, /Nested/],
      [{ source: '^/[$', match: 'regex', target: '/x' }, 422, /Invalid/],
      [{ source: '/x4', target: '/y', status: 303 }, 400, /./],
    ];
    for (const [body, status, msg] of cases) {
      const r = await root.json<{ error?: string }>('POST', '/api/v1/site/redirects', body);
      expect(r.status, JSON.stringify(body)).toBe(status);
      if (status !== 400) expect(r.body.error, JSON.stringify(body)).toMatch(msg);
    }
    await create({ source: '/ping', target: '/pong' });
    const loop = await root.json<{ error: string }>('POST', '/api/v1/site/redirects', {
      source: '/pong',
      target: '/ping',
    });
    expect(loop.status).toBe(409);
    expect(loop.body.error).toMatch(/loop/);
  });

  it('lists with search and paging; bulk delete; other sites cannot see the rules', async () => {
    const all = await root.json<{ redirects: Array<{ id: number; source: string }>; total: number }>(
      'GET',
      '/api/v1/site/redirects?q=old-30',
    );
    expect(all.body.redirects.map((r) => r.source).sort()).toEqual([
      '/old-301',
      '/old-302',
      '/old-307',
      '/old-308',
    ]);
    const regex = await root.json<{ total: number }>('GET', '/api/v1/site/redirects?match=regex');
    expect(regex.body.total).toBe(2);

    root.site = otherId;
    const id = all.body.redirects[0]!.id;
    expect(
      (await root.json('PUT', `/api/v1/site/redirects/${id}`, { source: '/z', target: '/y' })).status,
    ).toBe(404);
    expect((await root.json('DELETE', `/api/v1/site/redirects/${id}`)).status).toBe(404);
    expect((await root.json<{ total: number }>('GET', '/api/v1/site/redirects')).body.total).toBe(0);
    expect((await fetchOnce('/old-301', {}, 'seo-other.test')).res.status).toBe(404);
    root.site = siteId;

    const del = await root.json<{ removed: number }>('POST', '/api/v1/site/redirects/delete', {
      ids: all.body.redirects
        .filter((r) => r.source !== '/old-301')
        .slice(0, 2)
        .map((r) => r.id),
    });
    expect(del.body.removed).toBe(2);
  });
});

describe('404 monitor and redirect hits (batched, no write per request)', () => {
  it('counts in memory and flushes once; creating a redirect resolves the 404', async () => {
    await hitMonitor.flush(env);
    hitMonitor.reset();
    await env.DB.prepare('DELETE FROM not_found_log WHERE site_id = ?').bind(siteId).run();
    const writesBefore = await env.DB.prepare('SELECT count(*) n FROM not_found_log WHERE site_id = ?')
      .bind(siteId)
      .first<{ n: number }>();
    expect(writesBefore!.n).toBe(0);

    // First request flushes immediately (interval elapsed); the rest wait in memory.
    for (let i = 0; i < 3; i++)
      await fetchOnce('/lost-page', { headers: { referer: 'https://ref.example/a?secret=1' } });
    await fetchOnce('/other-lost');
    await fetchOnce('/old-301'); // redirect hit
    await hitMonitor.flush(env);

    const list = await root.json<{
      items: Array<{ path: string; hits: number; referrer: string | null }>;
      total: number;
    }>('GET', '/api/v1/site/seo/404s');
    expect(list.body.items.map((x) => [x.path, x.hits])).toEqual([
      ['/lost-page', 3],
      ['/other-lost', 1],
    ]);
    expect(list.body.items[0]!.referrer).toBe('https://ref.example/a'); // query stripped
    const hit = await env.DB.prepare("SELECT hits FROM redirects WHERE site_id = ? AND source = '/old-301'")
      .bind(siteId)
      .first<{ hits: number }>();
    expect(hit!.hits).toBeGreaterThanOrEqual(1);

    await root.json('POST', '/api/v1/site/redirects', {
      source: '/lost-page',
      target: '/kite-flying-basics',
    });
    const again = await root.json<{ items: Array<{ path: string }> }>(
      'GET',
      '/api/v1/site/seo/404s?order=recent',
    );
    expect(again.body.items.map((x) => x.path)).toEqual(['/other-lost']);
    const cleared = await root.json<{ removed: number }>('POST', '/api/v1/site/seo/404s/delete', {
      all: true,
    });
    expect(cleared.body.removed).toBe(1);
  });

  it('flushes stay within the per-flush statement budget', async () => {
    hitMonitor.reset();
    for (let i = 0; i < 45; i++) hitMonitor.record404(siteId, 'DB', `/burst-${i}`, null, Date.now());
    expect(await hitMonitor.flush(env)).toBe(30);
    expect(await hitMonitor.flush(env)).toBe(15);
    expect(await hitMonitor.flush(env)).toBe(0);
  });
});

describe('term SEO and link suggestions', () => {
  it('term title, description and noindex; noindexed terms leave the sitemap', async () => {
    const r = await root.json('PUT', `/api/v1/site/seo/terms/${news}`, {
      title: 'All the News %sep% %sitename%',
      description: 'Fresh kite news.',
      robots: { index: false, follow: true },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const { body } = await page('/category/news');
    expect(body).toContain('<title>All the News | Seo Site</title>');
    expect(meta(body, 'name', 'description')).toBe('Fresh kite news.');
    expect(meta(body, 'name', 'robots')).toBe('noindex, follow');
    const tax = await page('/sitemap-tax-category-1.xml');
    expect(tax.body).toContain('<urlset'); // other categories (Uncategorized) are still listed
    expect(tax.body).not.toContain('/category/news');
    expect((await author.json('PUT', `/api/v1/site/seo/terms/${news}`, {})).status).toBe(403);
    root.site = otherId;
    expect((await root.json('GET', `/api/v1/site/seo/terms/${news}`)).status).toBe(404);
    root.site = siteId;
  });

  it('link suggestions come from one FTS query over this site', async () => {
    const r = await editor.json<{ suggestions: Array<{ title: string }> }>(
      'GET',
      '/api/v1/site/seo/link-suggestions?q=kite%20flying',
    );
    expect(r.status).toBe(200);
    expect(r.body.suggestions.map((s) => s.title)).toContain('Kite Flying Basics');
  });

  it('internal meta (structured data) is not echoed to the editor, so a loaded post saves back unchanged', async () => {
    const faq = {
      type: 'faq',
      content: [
        {
          type: 'faqItem',
          attrs: { question: 'Is it windy?' },
          content: [para('Often.')],
        },
      ],
    };
    const p = await publish('Round Trip', { content: doc('Intro.', faq) });
    const loaded = await root.json<{ post: { updatedAt: number }; meta: Record<string, string> }>(
      'GET',
      `/api/v1/site/posts/${p.id}`,
    );
    expect(Object.keys(loaded.body.meta).filter((k) => k.startsWith('_'))).toEqual([]);
    const r = await root.json('PUT', `/api/v1/site/posts/${p.id}`, {
      type: 'post',
      title: 'Round Trip',
      status: 'published',
      content: doc('Intro again.'),
      meta: loaded.body.meta,
      baseUpdatedAt: loaded.body.post.updatedAt,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });

  it('authors can read the snippet settings their SERP preview needs, but not the full settings', async () => {
    const r = await author.json<{ host: string; separator: string; titles: { single: string } }>(
      'GET',
      '/api/v1/site/seo/snippet',
    );
    expect(r.status).toBe(200);
    expect(r.body.host).toBe(HOST);
    expect(r.body.titles.single).toContain('%title%');
    expect((await author.json('GET', '/api/v1/site/seo/settings')).status).toBe(403);
  });
});

describe('IndexNow', () => {
  const queued = async () =>
    (
      await env.DB.prepare('SELECT url FROM indexnow_queue WHERE site_id = ? ORDER BY url').bind(siteId).all<{
        url: string;
      }>()
    ).results.map((r) => r.url);

  it('publishing queues URLs; the cron sends one batch per site and clears the queue', async () => {
    const s = await putSettings({ indexNow: { enabled: true, key: null } });
    await env.DB.prepare('DELETE FROM indexnow_queue WHERE site_id = ?').bind(siteId).run();
    const a = await publish('Index Me Now');
    const b = await publish('Café Crème');
    expect(await queued()).toEqual([a.path, b.path].sort());

    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const ok = async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(null, { status: 202 });
    };
    // Outside production nothing is sent (dev/test sites must not ping search engines)…
    const dry = await flushIndexNow(env, { fetcher: ok });
    expect(calls).toHaveLength(0);
    expect(dry.find((r) => r.siteId === siteId)).toMatchObject({ sent: 0, dropped: 2 });

    // …in production it is one POST with every queued URL.
    await publish('Index Me Too');
    await publish('And Me');
    const out = await flushIndexNow(env, { fetcher: ok, send: true });
    expect(out.find((r) => r.siteId === siteId)).toMatchObject({ sent: 2, status: 202 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(INDEXNOW_ENDPOINT);
    expect(calls[0]!.body).toEqual({
      host: HOST,
      key: s.indexNow.key,
      keyLocation: `${O}/${s.indexNow.key}.txt`,
      urlList: [`${O}/and-me`, `${O}/index-me-too`],
    });
    expect(await queued()).toEqual([]);
  });

  it('keeps the queue on 429/5xx, drops it on other 4xx, clears it when IndexNow is off', async () => {
    await publish('Retry Later');
    const status = (n: number) => async () => new Response(null, { status: n });
    await flushIndexNow(env, { fetcher: status(429), send: true });
    expect(await queued()).toEqual(['/retry-later']);
    await flushIndexNow(env, { fetcher: status(503), send: true });
    expect(await queued()).toEqual(['/retry-later']);
    await flushIndexNow(env, { fetcher: status(403), send: true });
    expect(await queued()).toEqual([]);

    await putSettings({ indexNow: { enabled: false, key: null } });
    await publish('Not Announced');
    let called = false;
    await flushIndexNow(env, {
      fetcher: async () => {
        called = true;
        return new Response(null, { status: 200 });
      },
      send: true,
    });
    expect(called).toBe(false);
    expect(await queued()).toEqual([]);
    expect((await page(`/${'a'.repeat(32)}.txt`)).res.status).toBe(404);
  });

  it('the nightly job prunes 404s not seen for 90 days', async () => {
    const now = Math.floor(Date.now() / 1000);
    await env.DB.prepare('DELETE FROM not_found_log WHERE site_id = ?').bind(siteId).run();
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO not_found_log (site_id, path, hits, first_seen, last_seen) VALUES (?, ?, 1, ?, ?)',
      ).bind(siteId, '/ancient', now - 200 * 86400, now - 100 * 86400),
      env.DB.prepare(
        'INSERT INTO not_found_log (site_id, path, hits, first_seen, last_seen) VALUES (?, ?, 1, ?, ?)',
      ).bind(siteId, '/recent', now - 10, now - 10),
    ]);
    const out = await nightly(env, now);
    expect(out.notFound).toBe(1);
    const left = await root.json<{ items: Array<{ path: string }> }>('GET', '/api/v1/site/seo/404s');
    expect(left.body.items.map((i) => i.path)).toEqual(['/recent']);
  });
});
