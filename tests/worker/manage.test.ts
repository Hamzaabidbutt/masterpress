/** Bulk actions, translations, comments, site code, cache, remote media, and the MCP tools for them. */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import worker from '../../worker/src/index';
import { count } from './helpers';
import { worker as adminFetch, connect } from './oauth';
import { signUp } from './users';

type Client = Awaited<ReturnType<typeof signUp>>['client'];
let root: Client;
let siteId: number;
const HOST = 'manage.test';
const doc = (t: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }],
});

async function page(path: string, init: RequestInit = {}) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://${HOST}${path}`, { redirect: 'manual', ...init }) as Request<
      unknown,
      IncomingRequestCfProperties
    >,
    env,
    ctx,
  );
  const body = await res.text();
  await waitOnExecutionContext(ctx);
  return { status: res.status, headers: res.headers, body, state: res.headers.get('x-mp-cache') };
}
async function post(title: string, extra: Record<string, unknown> = {}) {
  const r = await root.json<{ post: { id: number; path: string; status: string } }>(
    'POST',
    '/api/v1/site/posts',
    { type: 'post', title, status: 'published', content: doc(`Body of ${title}`), ...extra },
  );
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.post;
}
const api = async <T = Record<string, never>>(method: string, path: string, body?: unknown, status = 200) => {
  const r = await root.json<T>(method, `/api/v1/site${path}`, body);
  expect(r.status, `${method} ${path}: ${JSON.stringify(r.body)}`).toBe(status);
  return r.body;
};

beforeAll(async () => {
  root = (await signUp({ email: 'root-manage@example.com', isSuperadmin: true })).client;
  siteId = (
    await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
      name: 'Manage',
      handle: 'manage',
      primaryHostname: HOST,
    })
  ).body.site.id;
  root.site = siteId;
});
afterEach(() => vi.unstubAllGlobals());

describe('bulk actions', () => {
  it('unpublishes, publishes a few at a time, trashes, restores and deletes', async () => {
    const a = await post('Bulk A');
    const b = await post('Bulk B');
    const c = await post('Bulk C');
    expect((await page(a.path)).status).toBe(200);
    const ids = [a.id, b.id, c.id];
    const d = await api<{ done: number[]; remaining: number[] }>('POST', '/posts/bulk', {
      ids,
      action: 'draft',
    });
    expect(d).toMatchObject({ done: ids, remaining: [] });
    expect((await page(a.path)).status).toBe(404);

    let left = ids;
    const done: number[] = [];
    for (let i = 0; left.length && i < 5; i++) {
      const r = await api<{ done: number[]; failed: unknown[]; remaining: number[] }>('POST', '/posts/bulk', {
        ids: left,
        action: 'publish',
      });
      expect(r.failed).toEqual([]);
      done.push(...r.done);
      left = r.remaining;
    }
    expect(done).toEqual(ids);
    expect((await page(a.path)).body).toContain('Body of Bulk A');

    // Deleting needs the trash first; other posts are not touched.
    const early = await api<{ done: number[]; failed: { error: string }[] }>('POST', '/posts/bulk', {
      ids: [a.id],
      action: 'delete',
    });
    expect(early.done).toEqual([]);
    expect(early.failed[0]!.error).toBe('Not in the trash');
    await api('POST', '/posts/bulk', { ids: [a.id, b.id], action: 'trash' });
    expect((await page(b.path)).status).toBe(404);
    await api('POST', '/posts/bulk', { ids: [b.id], action: 'restore' });
    await api('POST', '/posts/bulk', { ids: [a.id], action: 'delete' });
    expect(await count('SELECT count(*) n FROM posts WHERE id = ?', a.id)).toBe(0);
    expect(await count("SELECT count(*) n FROM posts WHERE id = ? AND status = 'draft'", b.id)).toBe(1);
    expect(await count("SELECT count(*) n FROM audit_log WHERE action LIKE 'post.bulk_%'")).toBe(4);
  });

  it('adds and removes terms, updates archives and never leaves a post without a category', async () => {
    const news = await api<{ term: { id: number } }>(
      'POST',
      '/terms',
      { taxonomy: 'category', name: 'Fresh' },
      201,
    );
    const p = await post('Termed');
    // Left of the sidebar, which lists recent posts everywhere.
    const listed = async () => (await page('/category/fresh')).body.split('<aside')[0];
    expect(await listed()).not.toContain('Termed');
    await api('POST', '/posts/bulk', { ids: [p.id], action: 'terms', add: [news.term.id] });
    expect(await listed()).toContain('Termed');
    const all = await api<{ termIds: number[] }>('GET', `/posts/${p.id}`);
    await api('POST', '/posts/bulk', { ids: [p.id], action: 'terms', remove: all.termIds });
    const after = await api<{ termIds: number[] }>('GET', `/posts/${p.id}`);
    expect(after.termIds).toHaveLength(1);
    expect(after.termIds[0]).not.toBe(news.term.id);
  });
});

describe('duplicate and translations', () => {
  it('copies a post to a draft', async () => {
    const p = await post('Original', { excerpt: 'Short' });
    const r = await api<{ post: { id: number; status: string; slug: string } }>(
      'POST',
      `/posts/${p.id}/duplicate`,
      undefined,
      201,
    );
    expect(r.post.status).toBe('draft');
    const copy = await api<{ post: { title: string; excerpt: string; path: null } }>(
      'GET',
      `/posts/${r.post.id}`,
    );
    expect(copy.post).toMatchObject({ title: 'Original (copy)', excerpt: 'Short', path: null });
  });

  it('starts a translation, prefixes its URL and sets the language of the page', async () => {
    const about = await post('About us', { type: 'page' });
    const r = await api<{ post: { id: number } }>(
      'POST',
      `/posts/${about.id}/translations`,
      { locale: 'es' },
      201,
    );
    const es = await api<{ post: { updatedAt: number } }>('PUT', `/posts/${r.post.id}`, {
      type: 'page',
      title: 'Sobre nosotros',
      status: 'published',
      content: doc('Hola'),
    });
    expect(es.post).toMatchObject({ path: '/es/about-us' });
    const html = (await page('/es/about-us')).body;
    expect(html).toMatch(/<html lang="es"/);
    expect(html).toContain('hreflang="en"');
    expect((await page('/about-us')).body).toContain(`hreflang="es" href="https://${HOST}/es/about-us"`);
    await api('POST', `/posts/${about.id}/translations`, { locale: 'es' }, 409);
  });
});

describe('comments', () => {
  const send = (body: Record<string, string | number>, headers: Record<string, string> = {}) =>
    page('/_mp/comment', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: `https://${HOST}`,
        'cf-connecting-ip': crypto.randomUUID(),
        ...headers,
      },
      body: new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])).toString(),
    });

  it('are off by default, then wait for approval, show, get a reply and can be removed', async () => {
    const p = await post('Talk to me');
    expect((await page(p.path)).body).not.toContain('comment-form');
    const good = { post: p.id, name: 'Reader', email: 'reader@example.com', body: 'Nice <b>post</b>' };
    expect((await send(good)).status).toBe(403);

    await api('PUT', '/settings/discussion', {
      enabled: true,
      moderation: 'all',
      closeAfterDays: 0,
      allPosts: 'open',
    });
    const open = (await page(p.path)).body;
    expect(open).toContain('comment-form');
    expect(open).not.toMatch(/>0</);

    expect((await send(good, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await send({ ...good, email: 'nope' })).status).toBe(422);
    expect((await send({ ...good, website: 'spam' })).status).toBe(303);
    expect(await count('SELECT count(*) n FROM comments WHERE site_id = ?', siteId)).toBe(0);
    const res = await send(good);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`${p.path}#comment-received`);
    expect((await page(p.path)).body).not.toContain('Nice &lt;b&gt;');
    // The email address itself is never stored.
    expect(await count("SELECT count(*) n FROM comments WHERE author_email_hash LIKE '%@%'")).toBe(0);

    const list = await api<{ comments: { id: number }[]; counts: { pending: number } }>('GET', '/comments');
    expect(list.counts.pending).toBe(1);
    const id = list.comments[0]!.id;
    await api('POST', '/comments/bulk', { ids: [id], action: 'approve' });
    expect((await page(p.path)).body).toContain('Nice &lt;b&gt;post&lt;/b&gt;');
    await api('POST', `/comments/${id}/reply`, { body: 'Thank you' }, 201);
    expect((await page(p.path)).body).toContain('Thank you');
    await api('POST', '/comments/bulk', { ids: [id], action: 'delete' }, 409);
    await api('POST', '/comments/bulk', { ids: [id], action: 'trash' });
    await api('POST', '/comments/bulk', { ids: [id], action: 'delete' });
    expect((await page(p.path)).body).not.toContain('Nice &lt;b&gt;');
  });

  it('limits how fast one visitor can comment, and files link spam', async () => {
    const p = await post('Busy');
    const ip = { 'cf-connecting-ip': '203.0.113.9' };
    const c = (n: number) => ({ post: p.id, name: 'A', email: 'a@example.com', body: `Comment ${n}` });
    await send({ ...c(0), body: 'http://a.x http://b.x http://c.x http://d.x' }, ip);
    expect(await count("SELECT count(*) n FROM comments WHERE post_id = ? AND status = 'spam'", p.id)).toBe(
      1,
    );
    const codes: number[] = [];
    for (let i = 1; i < 7; i++) codes.push((await send(c(i), ip)).status);
    expect(codes).toContain(429);
  });
});

describe('code, ads.txt and cache', () => {
  it('prints analytics and own scripts under a policy that lets them run, and only then', async () => {
    const before = await page('/');
    expect(before.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect((await page('/ads.txt')).status).toBe(404);
    await api('PUT', '/settings/code', {
      ga4: 'G-ABC1234567',
      adsense: 'ca-pub-1234567890123456',
      head: '<meta name="verify" content="x">',
      body: '<script>window.mine=1</script>',
    });
    const after = await page('/');
    expect(after.state).not.toBe('HIT');
    expect(after.body).toContain('googletagmanager.com/gtag/js?id=G-ABC1234567');
    expect(after.body).toContain('<meta name="verify" content="x">');
    expect(after.body).toContain('<script>window.mine=1</script>');
    expect(after.headers.get('content-security-policy')).toContain("'unsafe-inline'");
    expect(after.headers.get('content-security-policy')).toContain("object-src 'none'");
    expect((await page('/ads.txt')).body).toContain(
      'google.com, pub-1234567890123456, DIRECT, f08c47fec0942fa0',
    );
    await api('PUT', '/settings/code', { ga4: 'not-an-id' }, 400);
    await api('PUT', '/settings/code', {});
    expect((await page('/')).headers.get('content-security-policy')).toContain("default-src 'none'");
  });

  it('clear cache makes every stored page rebuild on the next visit', async () => {
    const p = await post('Cached');
    await page(p.path);
    expect((await page(p.path)).state).toBe('HIT');
    await api('POST', '/cache/clear');
    expect((await page(p.path)).state).toBe('UPDATED');
    expect((await page(p.path)).state).toBe('HIT');
    expect(
      await count("SELECT count(*) n FROM audit_log WHERE action = 'cache.clear' AND site_id = ?", siteId),
    ).toBe(1);
  });

  it('a changed front page is new for the very next visitor', async () => {
    const p = await post('Welcome', { type: 'page' });
    await api('PUT', '/settings/reading', { front: 'page', frontPageId: p.id, perPage: 10 });
    expect((await page('/')).body).toContain('Body of Welcome');
    await api('PUT', `/posts/${p.id}`, {
      type: 'page',
      title: 'Welcome',
      status: 'published',
      content: doc('Changed words'),
    });
    expect((await page('/')).body).toContain('Changed words');
    await api('PUT', '/settings/reading', { front: 'posts', perPage: 10 });
  });

  it('answers an old stylesheet address with the current styles', async () => {
    const r = await page('/_mp/t/atlas.0000000000.css');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/css');
  });
});

// 1×1 PNG
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('media from a link or base64', () => {
  it('stores the file, reads its size, and refuses private addresses and other types', async () => {
    const r = await api<{ media: { id: number; width: number; mime: string; url: string } }>(
      'POST',
      '/media/remote',
      { data: PNG, filename: 'Dot One.png', alt: 'A dot' },
      201,
    );
    expect(r.media).toMatchObject({ width: 1, height: 1, mime: 'image/png', alt: 'A dot' });
    expect(r.media.url).toMatch(/dot-one\.png$/);
    await api('POST', '/media/remote', { data: btoa('<svg onload=alert(1)></svg>') }, 415);
    await api('POST', '/media/remote', { url: 'http://169.254.169.254/latest' }, 400);
    await api('POST', '/media/remote', { url: 'http://localhost/a.png' }, 400);
    await api('POST', '/media/remote', {}, 400);

    vi.stubGlobal('fetch', async (u: string) => {
      if (u === 'https://img.example/start')
        return new Response(null, { status: 302, headers: { location: 'http://10.0.0.1/x.png' } });
      return new Response(Uint8Array.from(atob(PNG), (c) => c.charCodeAt(0)));
    });
    const f = await api<{ media: { filename: string } }>(
      'POST',
      '/media/remote',
      { url: 'https://img.example/pic.png' },
      201,
    );
    expect(f.media.filename).toBe('pic.png');
    await api('POST', '/media/remote', { url: 'https://img.example/start' }, 400); // redirect to a private address
  });
});

describe('general settings and users', () => {
  it('renames the site and changes its language', async () => {
    await api('PUT', '/settings/general', { name: 'Renamed', timezone: 'Asia/Karachi' });
    expect((await page('/')).body).toContain('Renamed');
    expect((await api<{ general: { timezone: string } }>('GET', '/settings/general')).general.timezone).toBe(
      'Asia/Karachi',
    );
  });

  it('lets a superadmin see and change a person’s sites', async () => {
    const u = await signUp({ email: 'worker@example.com', siteId, role: 'author' });
    const get = () =>
      root.json<{ sites: { id: number; role: string }[]; user: { passkeys: number } }>(
        'GET',
        `/api/v1/network/users/${u.userId}`,
      );
    expect((await get()).body).toMatchObject({
      sites: [{ id: siteId, role: 'author' }],
      user: { passkeys: 1 },
    });
    await root.json('PUT', `/api/v1/network/users/${u.userId}/sites/${siteId}`, { role: 'editor' });
    expect((await get()).body.sites[0]!.role).toBe('editor');
    await root.json('PUT', `/api/v1/network/users/${u.userId}/sites/${siteId}`, { role: null });
    expect((await get()).body.sites).toEqual([]);
    expect((await u.client.json('GET', `/api/v1/network/users/${u.userId}`)).status).toBe(403);
  });
});

describe('MCP: the whole website', () => {
  let token: string;
  let writeOnly: string;
  beforeAll(async () => {
    token = (await connect(root, 'manage')).access;
    writeOnly = (await connect(root, 'write')).access;
  });
  async function raw(t: string, name: string, args: Record<string, unknown>) {
    const res = await adminFetch('/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: { site: siteId, ...args } },
      }),
    });
    return {
      status: res.status,
      body: (await res.json()) as { result?: { isError?: boolean; content: { text: string }[] } },
    };
  }
  async function tool(name: string, args: Record<string, unknown> = {}) {
    const r = await raw(token, name, args);
    expect(r.body.result?.isError, `${name}: ${r.body.result?.content[0]?.text}`).toBeFalsy();
    // biome-ignore lint/suspicious/noExplicitAny: test helper
    return JSON.parse(r.body.result!.content[0]!.text) as Record<string, any>;
  }

  it('needs its own permission', async () => {
    expect((await raw(writeOnly, 'clear_cache', {})).status).toBe(403);
    expect((await raw(writeOnly, 'upload_media', { data: PNG })).status).toBe(200);
  });

  it('sets logo, favicon, tagline, menu, front page, CSS and a footer widget', async () => {
    const m = await tool('upload_media', { data: PNG, filename: 'logo.png', alt: 'Logo' });
    await tool('update_site_settings', {
      logoMediaId: m.media.id,
      faviconMediaId: m.media.id,
      tagline: 'Made by an assistant',
    });
    const p = await post('Landing', { type: 'page' });
    await tool('update_site_settings', { frontPageId: p.id });
    await tool('save_menu', {
      name: 'Main',
      location: 'primary',
      items: [{ home: true }, { postId: p.id, children: [{ label: 'Docs', url: 'https://docs.example/' }] }],
    });
    await tool('set_custom_css', { css: '.x{color:red}' });
    await tool('update_theme', { changes: { colors: { darkMode: 'auto' } } });
    const theme = await tool('get_theme', { schema: true });
    expect(theme.schemas.footer.type).toBe('object');
    expect(theme.settings).toMatchObject({ css: '.x{color:red}', colors: { darkMode: 'auto' } });
    const footer = theme.parts.find((x: { kind: string }) => x.kind === 'footer');
    footer.data.main = {
      ...footer.data.main,
      visible: true,
      columns: 1,
      cols: [[{ type: 'html', format: 'html', content: '<p>Footer by <strong>AI</strong></p>' }]],
    };
    await tool('save_theme_part', { id: footer.id, kind: 'footer', data: footer.data });

    const html = (await tool('render_page', { path: '/', part: 'all' })).html as string;
    expect(html).toContain('Body of Landing');
    expect(html).toContain('logo.png');
    expect(html).toContain('.x{color:red}');
    expect(html).toContain('Footer by <strong>AI</strong>');
    expect(html).toContain('https://docs.example/');
    // The same for visitors.
    expect((await page('/')).body).toContain('Footer by <strong>AI</strong>');
    const s = await tool('get_site_settings');
    expect(s).toMatchObject({
      identity: { tagline: 'Made by an assistant' },
      reading: { frontPageId: p.id },
    });
    const { menus } = await tool('list_menus');
    expect(menus.find((m: { location: string }) => m.location === 'primary').items).toHaveLength(2);
    // A preset keeps the site's own CSS.
    await tool('apply_theme_preset', { preset: theme.presets[0].name });
    expect((await tool('get_theme')).settings.css).toBe('.x{color:red}');
    await tool('update_site_settings', { frontPageId: null });
  });

  it('edits and deletes redirects and terms, and changes many posts at once', async () => {
    const r = await tool('create_redirect', { source: '/old-a', target: '/new-a' });
    await tool('update_redirect', { id: r.redirect.id, target: '/newer-a' });
    expect((await page('/old-a')).headers.get('location')).toContain('/newer-a');
    await tool('delete_redirects', { ids: [r.redirect.id] });
    expect((await page('/old-a')).status).toBe(404);

    const t = await tool('create_term', { taxonomy: 'post_tag', name: 'Temp' });
    await tool('update_term', { id: t.id, name: 'Lasting', slug: 'lasting' });
    const p = await post('Tagged by AI');
    await tool('bulk_update_posts', { ids: [p.id], action: 'terms', addTermIds: [t.id] });
    expect((await page('/tag/lasting')).body).toContain('Tagged by AI');
    await tool('delete_term', { id: t.id });
    expect((await tool('list_terms', { taxonomy: 'post_tag' })).terms).toEqual([]);
  });

  it('keeps sections and details in HTML', async () => {
    const html =
      '<section class="mp-sec--accent hero" id="top"><h2>Hi</h2><details open><summary>More</summary><p>Text</p></details></section>';
    const p = await tool('create_post', {
      title: 'Rich',
      format: 'html',
      content: html,
      status: 'published',
    });
    const live = (await page(p.path)).body;
    expect(live).toMatch(/<section[^>]*class="[^"]*hero/);
    expect(live).toMatch(/<details[^>]*open/);
    const back = await tool('get_post', { id: p.id, format: 'html' });
    expect(back.content).toContain('<details');
    expect(back.content).toContain('hero');
  });
});
