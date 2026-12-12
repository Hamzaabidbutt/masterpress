import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { blockedHost, internalPath, USER_AGENT } from '../../worker/src/core/links';
import { tick } from '../../worker/src/cron';
import { Meter, TICK_LIMITS } from '../../worker/src/cron/budget';
import { htmlKey } from '../../worker/src/public/http';
import { renderPostToStore } from '../../worker/src/public/invalidate';
import { count } from './helpers';
import { signUp } from './users';

type Client = Awaited<ReturnType<typeof signUp>>['client'];
let root: Client;
let siteId: number;
const HOST = 'links.test';
const now = () => Math.floor(Date.now() / 1000);

const linked = (...hrefs: string[]) => ({
  type: 'doc',
  content: hrefs.map((href, i) => ({
    type: 'paragraph',
    content: [{ type: 'text', text: `link ${i}`, marks: [{ type: 'link', attrs: { href } }] }],
  })),
});

async function post(title: string, extra: Record<string, unknown> = {}) {
  const res = await root.json<{ post: { id: number; path: string } }>('POST', '/api/v1/site/posts', {
    title,
    status: 'published',
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: title }] }] },
    ...extra,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.post;
}

const statusOf = async (url: string) =>
  env.DB.prepare('SELECT http_status AS status, error FROM links WHERE site_id = ? AND url = ?')
    .bind(siteId, url)
    .first<{ status: number | null; error: string | null }>();

/** A fake internet: answers by host, records every request. */
function fakeNet() {
  const calls: Array<{ url: string; method: string; redirect?: string; ua: string | null }> = [];
  const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, redirect: init?.redirect, ua: new Headers(init?.headers).get('user-agent') });
    const host = new URL(url).hostname;
    if (host === 'gone.example') return new Response(null, { status: 404 });
    if (host === 'moved.example') return new Response(null, { status: 301, headers: { location: '/x' } });
    if (host === 'busy.example') return new Response(null, { status: 429 });
    if (host === 'nohead.example')
      return new Response(method === 'HEAD' ? null : 'ok', { status: method === 'HEAD' ? 405 : 200 });
    if (host === 'slow.example')
      throw Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' });
    return new Response(null, { status: 200 });
  };
  return { calls, fetcher };
}

beforeAll(async () => {
  root = (await signUp({ email: 'root-links@example.com', isSuperadmin: true })).client;
  const res = await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
    name: 'Links',
    handle: 'links',
    primaryHostname: HOST,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  siteId = res.body.site.id;
  root.site = siteId;
});

describe('helpers', () => {
  it('normalises internal paths and refuses private hosts', () => {
    expect(internalPath('/a/b/?x=1#top')).toBe('/a/b');
    expect(internalPath(`https://${HOST}/caf%C3%A9`)).toBe('/café');
    expect(internalPath('//evil.example/x')).toBeNull();
    expect(internalPath('/../etc')).toBeNull();
    for (const h of [
      'http://localhost/',
      'http://127.0.0.1:8080/',
      'http://10.1.2.3/',
      'http://192.168.0.1/',
      'http://[::1]/',
      'http://172.20.0.1/',
      'http://localhost./',
      'http://2130706433/', // 127.0.0.1 as one number
      'http://0x7f.1/',
      'http://100.64.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/',
      'http://intranet/',
      'http://255.255.255.255/',
      'ftp://example.com/',
      'file:///etc/passwd',
    ])
      expect(blockedHost(h), h).toBe(true);
    expect(blockedHost('https://example.com/')).toBe(false);
    expect(blockedHost('http://172.32.0.1/')).toBe(false);
    expect(blockedHost('http://100.128.0.1/')).toBe(false);
    expect(blockedHost('https://example.com./')).toBe(false);
  });
});

describe('link checker', () => {
  it('resolves internal links from the database and checks external ones by HEAD', async () => {
    const alive = await post('Alive');
    const cat = (
      await root.json<{ term: { id: number; path: string } }>('POST', '/api/v1/site/terms', {
        taxonomy: 'category',
        name: 'News',
      })
    ).body.term;
    await root.json('POST', '/api/v1/site/redirects', { source: '/old', target: alive.path, status: 301 });
    await root.json('POST', '/api/v1/site/redirects', {
      source: '/gone-for-good',
      target: null,
      status: 410,
    });
    await root.json('POST', '/api/v1/site/redirects', {
      source: '^/legacy/(\\d+)$',
      match: 'regex',
      target: `${alive.path}?id=$1`,
      status: 301,
    });
    const hrefs = [
      alive.path,
      `${alive.path}#comments`,
      `https://${HOST}${alive.path}`,
      '/missing-page',
      '/old',
      '/gone-for-good',
      '/legacy/42',
      cat.path,
      `${cat.path}/page/2`,
      '/feed',
      '/search',
      'https://ok.example/',
      'https://gone.example/x',
      'https://moved.example/',
      'https://busy.example/',
      'https://nohead.example/',
      'https://slow.example/',
      'http://127.0.0.1/admin',
    ];
    const linker = await post('Linker', { content: linked(...hrefs) });
    await post('Also links', { content: linked('https://ok.example/', '/missing-page') });
    expect(
      await count('SELECT COUNT(*) n FROM links WHERE site_id = ? AND post_id = ?', siteId, linker.id),
    ).toBe(
      hrefs.length - 1, // the #comments variant is the same link
    );

    const net = fakeNet();
    const meter = new Meter();
    const out = await tick(env, now() + 1, { meter, fetcher: net.fetcher });
    expect(out.errors).toEqual([]);
    expect(out.usage.d1).toBeLessThanOrEqual(TICK_LIMITS.d1);
    expect(out.linksChecked).toBe(hrefs.length - 1 + 2);

    // Internal: resolved like the renderer, without any request.
    expect(await statusOf(alive.path)).toEqual({ status: 200, error: null });
    expect(await statusOf(`https://${HOST}${alive.path}`)).toEqual({ status: 200, error: null });
    expect(await statusOf('/missing-page')).toEqual({ status: 404, error: null });
    expect((await statusOf('/old'))?.status).toBe(301);
    expect((await statusOf('/gone-for-good'))?.status).toBe(410);
    expect((await statusOf('/legacy/42'))?.status).toBe(301);
    expect((await statusOf(cat.path))?.status).toBe(200);
    expect((await statusOf(`${cat.path}/page/2`))?.status).toBe(200);
    expect((await statusOf('/feed'))?.status).toBe(200);
    expect((await statusOf('/search'))?.status).toBe(200);
    expect(net.calls.some((c) => c.url.includes(HOST))).toBe(false);

    // External: HEAD, no redirect following, a plain user agent, one request per distinct URL.
    expect((await statusOf('https://ok.example/'))?.status).toBe(200);
    expect((await statusOf('https://gone.example/x'))?.status).toBe(404);
    expect((await statusOf('https://moved.example/'))?.status).toBe(301);
    expect((await statusOf('https://nohead.example/'))?.status).toBe(200);
    expect(await statusOf('https://slow.example/')).toEqual({ status: null, error: 'Timed out' });
    expect(await statusOf('http://127.0.0.1/admin')).toEqual({ status: null, error: 'Blocked host' });
    // Throttled: not reported, retried later.
    expect(await statusOf('https://busy.example/')).toEqual({ status: null, error: null });
    expect(net.calls.filter((c) => c.url === 'https://ok.example/')).toHaveLength(1);
    expect(net.calls.filter((c) => c.url === 'https://nohead.example/').map((c) => c.method)).toEqual([
      'HEAD',
      'GET',
    ]);
    expect(net.calls.every((c) => c.redirect === 'manual' && c.ua === USER_AGENT)).toBe(true);
    expect(net.calls.some((c) => c.url.includes('127.0.0.1'))).toBe(false);
    expect(meter.used.fetch).toBe(net.calls.length);

    // Nothing is due again until its recheck time.
    const again = fakeNet();
    expect((await tick(env, now() + 2, { fetcher: again.fetcher })).linksChecked).toBe(0);
    expect(again.calls).toHaveLength(0);
  });

  it('reports broken and unreachable links with their posts, and rechecks on demand', async () => {
    const r = await root.json<{
      broken: Array<{ url: string; status: number; title: string; postId: number; hash: string }>;
      unreachable: Array<{ url: string; error: string }>;
      summary: { total: number; broken: number; unreachable: number; pending: number };
    }>('GET', '/api/v1/site/links');
    expect(r.status).toBe(200);
    expect(r.body.broken.map((b) => b.url).sort()).toEqual(
      ['/gone-for-good', '/missing-page', '/missing-page', 'https://gone.example/x'].sort(),
    );
    expect(r.body.broken.find((b) => b.url === 'https://gone.example/x')?.title).toBe('Linker');
    expect(r.body.unreachable.map((u) => u.error).sort()).toEqual(['Blocked host', 'Timed out']);
    expect(r.body.summary).toMatchObject({ broken: 4, unreachable: 2, pending: 1 });

    const one = r.body.broken.find((b) => b.url === 'https://gone.example/x')!;
    expect(
      (await root.json('POST', '/api/v1/site/links/recheck', { postId: one.postId, hash: one.hash })).body,
    ).toEqual({ queued: 1 });
    const all = await root.json<{ queued: number }>('POST', '/api/v1/site/links/recheck', {});
    expect(all.body.queued).toBe(6);
    const net = fakeNet();
    expect((await tick(env, now() + 3, { fetcher: net.fetcher })).linksChecked).toBeGreaterThanOrEqual(6);
    expect(
      await count("SELECT COUNT(*) n FROM audit_log WHERE site_id = ? AND action = 'links.recheck'", siteId),
    ).toBe(2);

    // Editors manage SEO; authors don't see the report.
    const author = (await signUp({ email: 'links-author@example.com', siteId, role: 'author' })).client;
    author.site = siteId;
    expect((await author.json('GET', '/api/v1/site/links')).status).toBe(403);
  });

  it('a tick never makes more than MAX_EXTERNAL_PER_TICK link requests', async () => {
    const many = Array.from({ length: 60 }, (_, i) => `https://many-${i}.example/`);
    await post('Link farm', { content: linked(...many) });
    const net = fakeNet();
    const meter = new Meter();
    const out = await tick(env, now() + 4, { meter, fetcher: net.fetcher });
    expect(net.calls.length).toBeLessThanOrEqual(20);
    expect(meter.used.fetch).toBeLessThanOrEqual(TICK_LIMITS.fetch);
    expect(out.deferred).toContain('links');
    expect(
      await count('SELECT COUNT(*) n FROM links WHERE site_id = ? AND checked_at IS NULL', siteId),
    ).toBeGreaterThan(0);
  });
});

describe('media edits re-render the pages that show the image', () => {
  const stored = async (path: string) => env.STORE.get(htmlKey(siteId, path)).then((o) => o?.text() ?? null);
  const versions = () =>
    env.DB.prepare('SELECT render_generation AS gen, listing_versions AS lv FROM sites WHERE id = ?')
      .bind(siteId)
      .first<{ gen: number; lv: string }>()
      .then((r) => ({ gen: r!.gen, lv: JSON.parse(r!.lv) as Record<string, number> }));
  const mediaRow = async (name: string) =>
    (await env.DB.prepare(
      `INSERT INTO media (site_id, storage_key, filename, mime, kind, width, height, bytes, alt, created_at, updated_at)
         VALUES (?, ?, ?, 'image/jpeg', 'image', 1200, 800, 1000, 'Old alt', 0, 0) RETURNING id`,
    )
      .bind(siteId, `sites/${siteId}/media/${name}.jpg`, `${name}.jpg`)
      .first<{ id: number }>())!.id;

  it('featured image: the post page and its listings, not the whole site', async () => {
    const img = await mediaRow('hero');
    const tag = (
      await root.json<{ term: { id: number } }>('POST', '/api/v1/site/terms', {
        taxonomy: 'post_tag',
        name: 'Pics',
      })
    ).body.term.id;
    const p = await post('With hero', { featuredMediaId: img, termIds: [tag] });
    await renderPostToStore(env, siteId, p.id);
    expect(await stored(p.path)).toContain('Old alt');
    const before = await versions();

    const res = await root.json('PATCH', `/api/v1/site/media/${img}`, { alt: 'A quokka smiling' });
    expect(res.status).toBe(200);
    const after = await versions();
    expect(after.gen).toBe(before.gen);
    expect(after.lv['type:post']).toBe((before.lv['type:post'] ?? 0) + 1);
    expect(after.lv[`term:${tag}`]).toBe((before.lv[`term:${tag}`] ?? 0) + 1);
    // The stale stored page is gone at once; the re-render brings the new alt text.
    const html = await stored(p.path);
    if (html) expect(html).toContain('A quokka smiling');
    await renderPostToStore(env, siteId, p.id);
    expect(await stored(p.path)).toContain('A quokka smiling');
    expect(
      await count(
        "SELECT COUNT(*) n FROM audit_log WHERE action = 'media.update' AND entity_id = ?",
        String(img),
      ),
    ).toBe(1);
  });

  it('unused media changes nothing; the site logo bumps the generation', async () => {
    const lone = await mediaRow('lone');
    const v0 = await versions();
    await root.json('PATCH', `/api/v1/site/media/${lone}`, { alt: 'Nobody sees me' });
    expect(await versions()).toEqual(v0);

    const logo = await mediaRow('logo');
    await env.DB.prepare(
      "INSERT INTO settings (site_id, key, value, updated_at) VALUES (?, 'site.identity', ?, 0) ON CONFLICT (site_id, key) DO UPDATE SET value = excluded.value",
    )
      .bind(siteId, JSON.stringify({ logoMediaId: logo }))
      .run();
    await root.json('PATCH', `/api/v1/site/media/${logo}`, { alt: 'Links Inc.' });
    expect((await versions()).gen).toBe(v0.gen + 1);
  });
});
