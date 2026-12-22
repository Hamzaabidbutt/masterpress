/**
 * Public pipeline: edge cache → R2 → render, stale-while-revalidate, dependency-exact invalidation,
 * HTTP semantics, and the "a cache hit never awaits D1" guarantee (binding spies).
 */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { versionStore } from '../../worker/src/core/version-store';
import { isStampFresh, parseVersionsRow } from '../../worker/src/core/versions';
import { drainRenderQueue } from '../../worker/src/cron';
import worker from '../../worker/src/index';
import { htmlKey } from '../../worker/src/public/http';
import { enqueueRender, renderPostToStore } from '../../worker/src/public/invalidate';
import { readStamp, servePublic } from '../../worker/src/public/pipeline';
import { signUp } from './users';

type Client = Awaited<ReturnType<typeof signUp>>['client'];
let root: Client;
let siteId: number;
let otherId: number;
let news: number;
let tips: number;
const HOST = 'blog.test';

const doc = (...paras: string[]) => ({
  type: 'doc',
  content: paras.map((t) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })),
});

async function get(path: string, init: RequestInit = {}, host = HOST) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://${host}${path}`, { redirect: 'manual', ...init }) as Request<
      unknown,
      IncomingRequestCfProperties
    >,
    env,
    ctx,
  );
  const body = init.method === 'HEAD' ? '' : await res.text();
  await waitOnExecutionContext(ctx); // let background work (R2 put, cache put, refresh) finish
  return { res, body, state: res.headers.get('x-mp-cache') };
}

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

const siteVersions = async (id = siteId) =>
  parseVersionsRow(
    (await env.DB.prepare(
      'SELECT content_version cv, listing_versions lv, render_generation gen, config_version cfg FROM sites WHERE id = ?',
    )
      .bind(id)
      .first<{ cv: number; lv: string; gen: number; cfg: number }>())!,
  );
const stampOf = async (path: string, id = siteId) => {
  const obj = await env.STORE.head(htmlKey(id, path));
  return obj ? readStamp(obj.customMetadata) : null;
};

beforeAll(async () => {
  root = (await signUp({ email: 'root-pipeline@example.com', isSuperadmin: true })).client;
  const s = await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
    name: 'Pipeline Blog',
    handle: 'pipeline',
    primaryHostname: HOST,
  });
  siteId = s.body.site.id;
  otherId = (
    await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
      name: 'Other',
      handle: 'other-pipe',
      primaryHostname: 'other.test',
    })
  ).body.site.id;
  root.site = siteId;
  news = (
    await root.json<{ term: { id: number } }>('POST', '/api/v1/site/terms', {
      taxonomy: 'category',
      name: 'News',
    })
  ).body.term.id;
  tips = (
    await root.json<{ term: { id: number } }>('POST', '/api/v1/site/terms', {
      taxonomy: 'category',
      name: 'Tips',
    })
  ).body.term.id;
});

describe('public pipeline', () => {
  it('renders the home page from D1, then serves it from the edge cache', async () => {
    await publish('Hello World', { termIds: [news] });
    const first = await get('/');
    expect(first.res.status).toBe(200);
    expect(first.state).toBe('MISS');
    expect(first.body).toContain('<!doctype html>');
    expect(first.body).toContain('Hello World');
    expect(first.body).toContain('<title>Pipeline Blog</title>');
    expect(first.body).toContain('<meta name="description" content="The latest posts from Pipeline Blog.">');
    expect(first.res.headers.get('content-security-policy')).toMatch(
      /style-src 'self' 'sha256-[A-Za-z0-9+/=]+'/,
    );
    expect(first.res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(first.res.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    expect(first.res.headers.get('etag')).toMatch(/^"[0-9a-f]{24}"$/);
    expect(await stampOf('/')).toMatchObject({ deps: { 'type:post': expect.any(Number) } });

    const second = await get('/');
    expect(second.state).toBe('HIT');
    expect(second.body).toBe(first.body);
  });

  it('a cache hit makes no D1 or R2 call at all (binding spies)', async () => {
    await get('/hello-world'); // warm the edge cache
    const touched: string[] = [];
    const spy = (name: string) =>
      new Proxy(
        {},
        {
          get(_t, prop) {
            touched.push(`${name}.${String(prop)}`);
            throw new Error(`${name}.${String(prop)} used on a cache hit`);
          },
        },
      );
    const spyEnv = {
      ...env,
      DB: spy('DB'),
      STORE: spy('STORE'),
      CONFIG: spy('CONFIG'),
    } as unknown as typeof env;
    const versions = versionStore.peek(siteId)!;
    const site = {
      id: siteId,
      handle: 'pipeline',
      name: 'Pipeline Blog',
      status: 'active',
      shard: 'DB',
      theme: 'atlas',
      locale: 'en',
      timezone: 'UTC',
      primaryHost: HOST,
    } as const;
    const pending: Promise<unknown>[] = [];
    const res = await servePublic(
      new Request(`https://${HOST}/hello-world`),
      spyEnv,
      (p) => pending.push(p),
      site,
      versions,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('x-mp-cache')).toBe('HIT');
    expect(pending).toHaveLength(0);
    expect(touched).toEqual([]);
  });

  it('after an edit: the stored copy is dropped, the very next visitor gets the new page', async () => {
    const p = await publish('Edit Me');
    const v1 = await get(p.path);
    expect(v1.body).toContain('<h1 class="entry-title">Edit Me</h1>');
    expect(await env.STORE.head(htmlKey(siteId, p.path))).not.toBeNull();

    const upd = await root.json('PUT', `/api/v1/site/posts/${p.id}`, {
      type: 'post',
      title: 'Edit Me',
      status: 'published',
      content: doc('A brand new body.'),
    });
    expect(upd.status).toBe(200);
    expect(await env.STORE.head(htmlKey(siteId, p.path))).toBeNull(); // dropped at publish

    const next = await get(p.path);
    expect(next.state).toBe('UPDATED');
    expect(next.body).toContain('A brand new body.');
    const fresh = await get(p.path);
    expect(fresh.state).toBe('HIT');
    expect(fresh.body).toContain('A brand new body.');
  });

  it('renders single posts with author, categories, breadcrumbs, related posts and prev/next', async () => {
    await publish('Related One', { termIds: [news] });
    const p = await publish('With Friends', { termIds: [news] });
    const { body } = await get(p.path);
    expect(body).toContain('<nav class="crumbs" aria-label="Breadcrumb">');
    expect(body).toContain('<a href="/category/news">News</a>');
    expect(body).toMatch(/<span class="m-author">By <a href="\/author\/[a-z0-9-]+" rel="author">/);
    expect(body).toContain('<section class="related"');
    expect(body).toContain('Related One');
    expect(body).toContain('rel="prev"');
    // Author archive and term archive resolve.
    const author = /href="(\/author\/[a-z0-9-]+)"/.exec(body)![1]!;
    expect((await get(author)).body).toContain('With Friends');
    const cat = await get('/category/news');
    expect(cat.res.status).toBe(200);
    expect(cat.body).toContain('<h1>News</h1>');
    expect(cat.body).toContain('With Friends');
  });

  it('HTTP semantics: 404, canonical slash, /page/1, HEAD, 304, unknown methods', async () => {
    const nf = await get('/does-not-exist');
    expect(nf.res.status).toBe(404);
    expect(nf.body).toContain('Page not found');
    expect(await env.STORE.head(htmlKey(siteId, '/does-not-exist'))).toBeNull();

    const slash = await get('/hello-world/');
    expect(slash.res.status).toBe(301);
    expect(slash.res.headers.get('location')).toBe('/hello-world');
    expect((await get('//hello-world')).res.headers.get('location')).toBe('/hello-world');
    const home1 = await get('/page/1');
    expect(home1.res.status).toBe(301);
    expect(home1.res.headers.get('location')).toBe('/');
    const p1 = await get('/category/news/page/1');
    expect(p1.res.status).toBe(301);
    expect(p1.res.headers.get('location')).toBe('/category/news');
    expect((await get('/category/news/page/40')).res.status).toBe(404);

    await get('/hello-world'); // settle any stale copy left by earlier publishes
    const head = await get('/hello-world', { method: 'HEAD' });
    expect(head.state).toBe('HIT');
    expect(head.res.status).toBe(200);
    const etag = head.res.headers.get('etag')!;
    const nm = await get('/hello-world', { headers: { 'if-none-match': etag } });
    expect(nm.res.status).toBe(304);
    expect(nm.body).toBe('');
    expect((await get('/hello-world', { method: 'POST' })).res.status).toBe(405);
    expect((await get('/_mp/anything')).res.status).toBe(404);
    const robots = await get('/robots.txt');
    expect(robots.res.status).toBe(200);
    expect(robots.body).toMatch(
      /^User-agent: \*\nAllow: \/\nDisallow: \/search\nDisallow: \/_mp\/\n\nSitemap: https?:\/\/[^/]+\/sitemap\.xml\n$/,
    );
    expect(robots.res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
  });

  it('old URLs redirect after a slug change; trashed posts 404', async () => {
    const p = await publish('Moving Post');
    await get(p.path);
    const upd = await root.json<{ post: { path: string } }>('PUT', `/api/v1/site/posts/${p.id}`, {
      type: 'post',
      title: 'Moving Post',
      slug: 'moved-post',
      status: 'published',
      content: doc('moved'),
    });
    expect(upd.body.post.path).toBe('/moved-post');
    const old = await get(p.path);
    // The old edge copy is stale (cv moved), served once, then refreshed into a redirect.
    expect([200, 301]).toContain(old.res.status);
    const again = await get(p.path);
    expect(again.res.status).toBe(301);
    expect(again.res.headers.get('location')).toBe('/moved-post');
    expect((await get('/moved-post')).body).toContain('Moving Post');

    await root.json('POST', `/api/v1/site/posts/${p.id}/trash`);
    await get('/moved-post'); // stale once
    expect((await get('/moved-post')).res.status).toBe(404);
  });

  it('search uses FTS scoped to the site, is noindex and never stored in R2', async () => {
    const r = await get('/search?q=hello');
    expect(r.res.status).toBe(200);
    expect(r.body).toContain('Hello World');
    expect(r.body).toContain('<meta name="robots" content="noindex, follow">');
    expect(r.body).toContain('value="hello"');
    expect((await get('/search?q=zzzznothing')).body).toContain('Nothing matched your search');
    expect(await env.STORE.head(htmlKey(siteId, '/search'))).toBeNull();
  });

  it('tenancy: one host never serves another site’s paths or cache entries', async () => {
    root.site = otherId;
    await root.json('POST', '/api/v1/site/posts', {
      type: 'post',
      title: 'Only Other',
      status: 'published',
      content: doc('x'),
    });
    root.site = siteId;
    expect((await get('/only-other', {}, 'other.test')).res.status).toBe(200);
    expect((await get('/only-other')).res.status).toBe(404);
    expect((await get('/hello-world', {}, 'other.test')).res.status).toBe(404);
    expect((await get('/search?q=only', {}, HOST)).body).not.toContain('Only Other');
  });

  it('the queue consumer / cron fallback renders a post into R2', async () => {
    const p = await publish('Queued Render');
    await env.STORE.delete(htmlKey(siteId, p.path));
    expect(await renderPostToStore(env, siteId, p.id)).toBe(true);
    const stamp = await stampOf(p.path);
    expect(stamp?.gen).toBe((await siteVersions()).gen);
    expect(await renderPostToStore(env, siteId, 999_999)).toBe(false);
  });
});

describe('dependency tracking: publishing marks exactly the right pages stale', () => {
  it('uses the listings each page actually showed', async () => {
    // A layout with no widgets: only the page's own listings count.
    await env.DB.prepare('DELETE FROM theme_parts WHERE site_id = ?').bind(siteId).run();
    await env.DB.prepare(
      'UPDATE sites SET render_generation = render_generation + 1, content_version = content_version + 1 WHERE id = ?',
    )
      .bind(siteId)
      .run();
    const put = await root.json('PUT', '/api/v1/site/types/product', {
      name: 'product',
      labelSingular: 'Product',
      labelPlural: 'Products',
      rewriteBase: 'products',
      hasArchive: true,
    });
    expect(put.status, JSON.stringify(put.body)).toBe(201);
    const page = await root.json<{ post: { path: string } }>('POST', '/api/v1/site/posts', {
      type: 'page',
      title: 'About',
      status: 'published',
      content: doc('About us'),
    });
    const inNews = await publish('In News', { termIds: [news] });
    await publish('In Tips', { termIds: [tips] });
    await root.json('POST', '/api/v1/site/posts', {
      type: 'product',
      title: 'Widget',
      status: 'published',
      content: doc('w'),
    });

    const pages = ['/', page.body.post.path, inNews.path, '/category/news', '/category/tips', '/products'];
    for (const p of pages) expect((await get(p)).res.status, p).toBe(200);
    const deps: Record<string, Record<string, number>> = Object.fromEntries(
      await Promise.all(pages.map(async (p) => [p, (await stampOf(p))!.deps] as const)),
    );
    const depKeys = (p: string) => Object.keys(deps[p] ?? {}).sort();
    expect(depKeys('/about')).toEqual(['type:page']);
    expect(depKeys('/')).toEqual(['type:post']);
    expect(depKeys('/category/news')).toEqual([`term:${news}`]);
    expect(depKeys('/products')).toEqual(['type:product']);
    // Post: prev/next (type) + related (its terms).
    expect(depKeys(inNews.path)).toEqual([`term:${news}`, 'type:post'].sort());

    const freshness = async () => {
      const v = await siteVersions();
      const out: Record<string, boolean> = {};
      for (const p of pages) {
        const stamp = await stampOf(p);
        out[p] = !!stamp && isStampFresh(stamp, v);
      }
      return out;
    };
    expect(Object.values(await freshness()).every(Boolean)).toBe(true);

    // A product: only the product archive goes stale. The stored home page is dropped on every save,
    // because the saved page may be the one shown there.
    await root.json('POST', '/api/v1/site/posts', {
      type: 'product',
      title: 'Gadget',
      status: 'published',
      content: doc('g'),
    });
    expect(await freshness()).toEqual({
      '/': false,
      '/about': true,
      [inNews.path]: true,
      '/category/news': true,
      '/category/tips': true,
      '/products': false,
    });

    // A post in Tips: home, Tips archive, and posts (prev/next) — not News, the page or products.
    await publish('More Tips', { termIds: [tips] });
    const f = await freshness();
    expect(f['/']).toBe(false);
    expect(f['/category/tips']).toBe(false);
    expect(f[inNews.path]).toBe(false);
    expect(f['/category/news']).toBe(true);
    expect(f['/about']).toBe(true);
  });

  it('a render-generation bump (theme change) makes every stored page stale; the next visit rebuilds it', async () => {
    await get('/about'); // the last publish moved cv: one STALE serve re-tags the still-fresh R2 copy
    expect((await get('/about')).state).toBe('HIT');
    await env.DB.prepare(
      'UPDATE sites SET render_generation = render_generation + 1, content_version = content_version + 1 WHERE id = ?',
    )
      .bind(siteId)
      .run();
    versionStore.observe(siteId, await siteVersions());
    const v = await siteVersions();
    expect(isStampFresh((await stampOf('/about'))!, v)).toBe(false);
    expect((await get('/about')).state).toBe('UPDATED');
    expect((await stampOf('/about'))!.gen).toBe(v.gen);
    expect((await get('/about')).state).toBe('HIT');
  });
});

describe('publish flow: queue render with a D1 fallback', () => {
  const queued = () =>
    env.DB.prepare('SELECT task, attempts FROM render_queue WHERE site_id = ?')
      .bind(siteId)
      .all<{ task: string; attempts: number }>();

  it('the queue consumer renders a published post into R2 and acks', async () => {
    const p = await publish('Via Queue');
    await env.STORE.delete(htmlKey(siteId, p.path));
    const acked: string[] = [];
    const msg = (body: unknown, id: string) => ({
      id,
      body,
      timestamp: new Date(),
      attempts: 1,
      ack: () => acked.push(id),
      retry: () => acked.push(`retry:${id}`),
    });
    const ctx = createExecutionContext();
    await worker.queue!(
      {
        queue: 'masterpress-fanout',
        messages: [
          msg({ kind: 'render-post', siteId, postId: p.id }, 'a'),
          msg({ kind: 'render-post', siteId, postId: 1e9 }, 'b'),
        ],
        ackAll() {},
        retryAll() {},
      } as unknown as MessageBatch<never>,
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(acked).toEqual(['a', 'b']);
    expect(await stampOf(p.path)).not.toBeNull();
    // The stored copy is served straight from R2 on an edge miss.
    expect((await get(p.path)).state).toBe('R2');
  });

  it('falls back to render_queue when the queue refuses, and the cron drains it', async () => {
    const p = await publish('Via Cron');
    await env.STORE.delete(htmlKey(siteId, p.path));
    const refusing = {
      ...env,
      FANOUT: { send: () => Promise.reject(new Error('daily limit')) },
    } as unknown as typeof env;
    await enqueueRender(refusing, env.DB, siteId, p.id, Math.floor(Date.now() / 1000));
    await enqueueRender(refusing, env.DB, siteId, p.id, Math.floor(Date.now() / 1000)); // de-duplicated
    expect((await queued()).results).toEqual([{ task: `post:${p.id}`, attempts: 0 }]);

    expect(await drainRenderQueue(env, 3)).toBeGreaterThanOrEqual(1);
    expect((await queued()).results).toEqual([]);
    expect(await stampOf(p.path)).not.toBeNull();
  });

  it('a failing render is retried, then given up after 5 attempts', async () => {
    await env.DB.prepare('INSERT INTO render_queue (site_id, task, enqueued_at) VALUES (?, ?, 0)')
      .bind(siteId, 'post:424242')
      .run();
    const broken = {
      ...env,
      DB: new Proxy(env.DB, {
        get(t, prop) {
          if (prop === 'prepare') {
            return (sql: string) => {
              if (sql.includes('FROM sites')) throw new Error('render exploded');
              return t.prepare(sql);
            };
          }
          const v = Reflect.get(t, prop);
          return typeof v === 'function' ? v.bind(t) : v;
        },
      }),
    } as unknown as typeof env;
    for (let i = 1; i <= 4; i++) {
      await drainRenderQueue(broken, 1);
      expect((await queued()).results).toEqual([{ task: 'post:424242', attempts: i }]);
    }
    await drainRenderQueue(broken, 1);
    expect((await queued()).results).toEqual([]);
  });

  it('publishing drops the stored copy of the old path', async () => {
    const p = await publish('Drop Me');
    await get(p.path);
    expect(await stampOf(p.path)).not.toBeNull();
    await root.json('PUT', `/api/v1/site/posts/${p.id}`, {
      type: 'post',
      title: 'Drop Me',
      slug: 'dropped',
      status: 'published',
      content: doc('x'),
    });
    expect(await stampOf(p.path)).toBeNull();
  });
});
