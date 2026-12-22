/**
 * Feeds end to end through the Worker: RSS / Atom / JSON for the site, a term, an author and a
 * post-type archive; served from the cached document pipeline (edge HIT, stored under docs/, stale
 * after a publish); discovery links in page heads; summary-only mode; feeds switched off.
 */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import worker from '../../worker/src/index';
import { docKey } from '../../worker/src/seo/documents';
import { signUp } from './users';

type Client = Awaited<ReturnType<typeof signUp>>['client'];
let root: Client;
let siteId: number;
let news: number;
let authorSlug: string;
const HOST = 'feeds.test';
const O = `https://${HOST}`;

async function fetchOnce(path: string) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`${O}${path}`, { redirect: 'manual' }) as Request<unknown, IncomingRequestCfProperties>,
    env,
    ctx,
  );
  const body = await res.text();
  await waitOnExecutionContext(ctx);
  return { res, body };
}
async function page(path: string) {
  const first = await fetchOnce(path);
  return first.res.headers.get('x-mp-cache')?.includes('STALE') ? fetchOnce(path) : first;
}

const text = (t: string, href?: string) => ({
  type: 'text',
  text: t,
  ...(href ? { marks: [{ type: 'link', attrs: { href } }] } : {}),
});
async function publish(title: string, extra: Record<string, unknown> = {}) {
  const r = await root.json<{ post: { id: number; path: string } }>('POST', '/api/v1/site/posts', {
    type: 'post',
    title,
    status: 'published',
    excerpt: `About ${title}`,
    content: {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [text(`Body of ${title}, see `), text('the about page', '/about')] },
      ],
    },
    ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.post;
}
async function seoSettings(patch: Record<string, unknown>) {
  const cur = await root.json<{ settings: Record<string, unknown> }>('GET', '/api/v1/site/seo/settings');
  const r = await root.json('PUT', '/api/v1/site/seo/settings', { ...cur.body.settings, ...patch });
  expect(r.status).toBe(200);
}

beforeAll(async () => {
  root = (await signUp({ email: 'root-feeds@example.com', isSuperadmin: true })).client;
  siteId = (
    await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
      name: 'Feed & Friends',
      handle: 'feeds',
      primaryHostname: HOST,
    })
  ).body.site.id;
  root.site = siteId;
  news = (
    await root.json<{ term: { id: number } }>('POST', '/api/v1/site/terms', {
      taxonomy: 'category',
      name: 'News',
    })
  ).body.term.id;
  await publish('First Story', { termIds: [news] });
  await publish('Second <Story>');
  authorSlug = (
    (await env.DB.prepare('SELECT author_slug AS s FROM authors WHERE site_id = ?')
      .bind(siteId)
      .first<{ s: string }>()) as { s: string }
  ).s;
});

describe('site feeds', () => {
  it('RSS lists the newest posts with full, absolute content', async () => {
    const r = await page('/feed');
    expect(r.res.status).toBe(200);
    expect(r.res.headers.get('content-type')).toBe('application/rss+xml; charset=utf-8');
    expect(r.body).toContain('<title>Feed &amp; Friends</title>');
    expect(r.body).toContain(`<atom:link href="${O}/feed" rel="self"`);
    expect(r.body.indexOf('Second &lt;Story&gt;')).toBeLessThan(r.body.indexOf('First Story')); // newest first
    expect(r.body).toContain(`<link>${O}/first-story</link>`);
    expect(r.body).toContain('<category>News</category>');
    expect(r.body).toContain('<description>About First Story</description>');
    expect(r.body).toContain(`href="${O}/about"`); // root-relative link made absolute
    expect(r.body).not.toMatch(/href="\/about"/);
  });

  it('Atom and JSON Feed carry the same items', async () => {
    const a = await page('/feed/atom');
    expect(a.res.headers.get('content-type')).toBe('application/atom+xml; charset=utf-8');
    expect(a.body).toContain(`<link rel="self" type="application/atom+xml" href="${O}/feed/atom"/>`);
    expect(a.body.match(/<entry>/g)).toHaveLength(2);
    const j = await page('/feed/json');
    expect(j.res.headers.get('content-type')).toBe('application/feed+json; charset=utf-8');
    const feed = JSON.parse(j.body) as {
      feed_url: string;
      items: Array<{ url: string; content_html?: string }>;
    };
    expect(feed.feed_url).toBe(`${O}/feed/json`);
    expect(feed.items.map((i) => i.url)).toEqual([`${O}/second-story`, `${O}/first-story`]);
    expect(feed.items[0]!.content_html).toContain('Body of Second &lt;Story&gt;');
  });

  it('is cached like a page and goes stale when a post is published', async () => {
    await page('/feed');
    expect((await fetchOnce('/feed')).res.headers.get('x-mp-cache')).toBe('HIT');
    expect(await env.STORE.head(docKey(siteId, '/feed'))).not.toBeNull();
    await publish('Third Story');
    expect((await fetchOnce('/feed')).res.headers.get('x-mp-cache')).toBe('UPDATED');
    expect((await fetchOnce('/feed')).body).toContain(`<link>${O}/third-story</link>`);
  });
});

describe('archive feeds', () => {
  it('term feed lists only that term and refreshes when a post joins it', async () => {
    const r = await page('/category/news/feed');
    expect(r.res.status).toBe(200);
    expect(r.body).toContain('<title>Feed &amp; Friends » News</title>');
    expect(r.body).toContain('first-story');
    expect(r.body).not.toContain('second-story');
    await publish('Fourth Story', { termIds: [news] });
    expect((await page('/category/news/feed')).body).toContain('fourth-story');
  });

  it('author feed and unknown bases', async () => {
    const r = await page(`/author/${authorSlug}/feed/atom`);
    expect(r.res.status).toBe(200);
    expect(r.body).toContain('first-story');
    expect((await page('/category/nope/feed')).res.status).toBe(404);
    expect((await page('/author/nobody/feed')).res.status).toBe(404);
    expect((await page('/first-story/feed')).res.status).toBe(404);
  });
});

describe('discovery and settings', () => {
  it('pages link the site feed; archives also link their own', async () => {
    const home = await page('/');
    expect(home.body).toContain(
      `<link rel="alternate" type="application/rss+xml" title="Feed &amp; Friends » Feed" href="${O}/feed">`,
    );
    const cat = await page('/category/news');
    expect(cat.body).toContain(`href="${O}/category/news/feed"`);
  });

  it('summary-only feeds omit the HTML; switching feeds off removes them and the links', async () => {
    await seoSettings({ feeds: { enabled: true, items: 1, fullText: false } });
    const r = await page('/feed');
    expect(r.body).not.toContain('<content:encoded>');
    expect(r.body.match(/<item>/g)).toHaveLength(1);
    const j = JSON.parse((await page('/feed/json')).body) as { items: Array<Record<string, unknown>> };
    expect(j.items[0]).toHaveProperty('content_text');
    expect(j.items[0]).not.toHaveProperty('content_html');

    await seoSettings({ feeds: { enabled: false, items: 20, fullText: true } });
    expect((await page('/feed')).res.status).toBe(404);
    expect((await page('/')).body).not.toContain('application/rss+xml');
  });
});
