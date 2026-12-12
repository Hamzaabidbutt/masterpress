/**
 * Security headers on every kind of response the Worker sends, in both the test and the production
 * environment: public pages (fresh render, stored copy, edge hit, 304), 404, search, redirects, 410,
 * feeds, sitemaps, robots.txt, llms.txt, the admin shell, admin API JSON, errors, downloads and the import
 * proxy. A response kind added later without headers fails here.
 */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import worker from '../../worker/src/index';
import { signUp } from './users';

type Mode = 'test' | 'production';
type Client = Awaited<ReturnType<typeof signUp>>['client'];
let root: Client;
const sites: Record<Mode, { id: number; backup: number }> = {} as never;
// One site per mode: the edge cache keeps the headers a copy was made with.
const HOSTS: Record<Mode, string> = { test: 'headers.test', production: 'headers-prod.test' };

async function send(mode: Mode, url: string, init: RequestInit & { session?: boolean; site?: boolean } = {}) {
  const e = mode === 'production' ? { ...env, ENVIRONMENT: 'production' } : env;
  const headers = new Headers(init.headers);
  if (init.session) headers.set('cookie', `__Host-mp_sess=${root.cookies.get('__Host-mp_sess')}`);
  if (init.site) headers.set('x-mp-site', String(sites[mode].id));
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(url, { redirect: 'manual', ...init, headers }) as Request<
      unknown,
      IncomingRequestCfProperties
    >,
    e as typeof env,
    ctx,
  );
  await res.arrayBuffer();
  await waitOnExecutionContext(ctx);
  return res;
}

const directives = (csp: string | null) =>
  new Map(
    (csp ?? '')
      .split(';')
      .map((d) => d.trim())
      .filter(Boolean)
      .map((d) => {
        const [k, ...v] = d.split(/\s+/);
        return [k!, v.join(' ')] as const;
      }),
  );

/** Every response: no MIME sniffing; HSTS in production only. */
function baseline(res: Response, mode: Mode, what: string) {
  expect(res.headers.get('x-content-type-options'), what).toBe('nosniff');
  const hsts = res.headers.get('strict-transport-security');
  if (mode === 'production') expect(hsts, what).toMatch(/^max-age=31536000; includeSubDomains$/);
  else expect(hsts, what).toBeNull();
  expect(res.headers.get('x-mp-rid'), `${what}: internal header leaked`).toBeNull();
}

/** Public HTML: no script but the hashed speculation rules, no framing, no plugins, no base tag. */
function publicHtml(res: Response, mode: Mode, what: string) {
  baseline(res, mode, what);
  expect(res.headers.get('content-type'), what).toMatch(/^text\/html/);
  const d = directives(res.headers.get('content-security-policy'));
  expect(d.get('default-src'), what).toBe("'none'");
  expect(d.get('script-src') ?? '', what).toMatch(/^('none'|'sha256-[A-Za-z0-9+/=]+')$/);
  expect(d.get('style-src') ?? '', what).not.toContain('unsafe');
  expect(d.get('frame-ancestors'), what).toBe("'none'");
  expect(d.get('base-uri'), what).toBe("'none'");
  expect(d.get('form-action'), what).toBe("'self'");
  expect(d.has('upgrade-insecure-requests'), what).toBe(mode === 'production');
  expect(res.headers.get('referrer-policy'), what).toBe('strict-origin-when-cross-origin');
  expect(res.headers.get('cross-origin-opener-policy'), what).toBe('same-origin');
  expect(res.headers.get('permissions-policy'), what).toContain('camera=()');
}

/** Public non-HTML documents: opened directly they are inert. */
function publicDoc(res: Response, mode: Mode, what: string, type: RegExp) {
  baseline(res, mode, what);
  expect(res.headers.get('content-type'), what).toMatch(type);
  const d = directives(res.headers.get('content-security-policy'));
  expect(d.get('default-src'), what).toBe("'none'");
  expect(d.has('sandbox'), what).toBe(true);
}

/** Admin API: never a document, never framed, never cached. */
function adminApi(res: Response, mode: Mode, what: string) {
  baseline(res, mode, what);
  expect(res.headers.get('cache-control'), what).toBe('no-store');
  expect(res.headers.get('x-frame-options'), what).toBe('DENY');
  expect(res.headers.get('referrer-policy'), what).toBe('same-origin');
  const d = directives(res.headers.get('content-security-policy'));
  expect(d.get('default-src'), what).toBe("'none'");
  expect(d.get('frame-ancestors'), what).toBe("'none'");
  expect(d.has('sandbox'), what).toBe(true);
}

const doc = (t: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }],
});

beforeAll(async () => {
  root = (await signUp({ email: 'root-headers@example.com', isSuperadmin: true })).client;
  for (const mode of ['test', 'production'] as const) {
    const s = await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
      name: `Headers ${mode}`,
      handle: `headers-${mode}`,
      primaryHostname: HOSTS[mode],
    });
    root.site = s.body.site.id;
    const p = await root.json('POST', '/api/v1/site/posts', {
      type: 'post',
      title: 'Hello headers',
      slug: 'hello-headers',
      status: 'published',
      content: doc('Body.'),
    });
    expect(p.status).toBe(201);
    for (const [from, to, status] of [
      ['/old', '/hello-headers', 301],
      ['/gone', '', 410],
    ] as const) {
      const r = await root.json('POST', '/api/v1/site/redirects', {
        source: from,
        target: to,
        status,
        matchType: 'exact',
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
    }
    const b = await root.json<{ backup: { id: number } }>('POST', '/api/v1/site/backups');
    for (let i = 0; i < 20; i++) {
      const r = await root.json<{ backup: { status: string } }>(
        'POST',
        `/api/v1/site/backups/${b.body.backup.id}/step`,
      );
      if (r.body.backup.status === 'done') break;
    }
    sites[mode] = { id: s.body.site.id, backup: b.body.backup.id };
  }
});

describe.each<Mode>(['test', 'production'])('security headers (%s)', (mode) => {
  const pub = (path: string, init?: RequestInit) => send(mode, `https://${HOSTS[mode]}${path}`, init);
  const admin = (path: string, init?: Parameters<typeof send>[2]) =>
    send(mode, `https://admin.test${path}`, init);

  it('public pages: render, stored copy, edge hit and 304 keep the same policy', async () => {
    const first = await pub('/hello-headers');
    expect(first.status).toBe(200);
    publicHtml(first, mode, 'page');
    const again = await pub('/hello-headers');
    publicHtml(again, mode, `page (${again.headers.get('x-mp-cache')})`);
    const etag = again.headers.get('etag')!;
    const notModified = await pub('/hello-headers', { headers: { 'if-none-match': etag } });
    expect(notModified.status).toBe(304);
    baseline(notModified, mode, '304');
    publicHtml(await pub('/'), mode, 'home');
    publicHtml(await pub('/search?q=hello'), mode, 'search');
  });

  it('404, redirects and 410', async () => {
    const nf = await pub('/no-such-page');
    expect(nf.status).toBe(404);
    publicHtml(nf, mode, '404');
    const moved = await pub('/old');
    expect(moved.status).toBe(301);
    baseline(moved, mode, 'redirect');
    const gone = await pub('/gone');
    expect(gone.status).toBe(410);
    baseline(gone, mode, '410');
  });

  it('feeds, sitemaps, robots.txt and llms.txt', async () => {
    publicDoc(await pub('/feed'), mode, 'rss', /^application\/rss\+xml/);
    publicDoc(await pub('/feed/atom'), mode, 'atom', /^application\/atom\+xml/);
    publicDoc(await pub('/feed/json'), mode, 'json feed', /^application\/feed\+json/);
    publicDoc(await pub('/sitemap.xml'), mode, 'sitemap', /xml/);
    publicDoc(await pub('/robots.txt'), mode, 'robots', /^text\/plain/);
    const llms = await pub('/llms.txt');
    if (llms.status === 200) publicDoc(llms, mode, 'llms', /^text\/(plain|markdown)/);
    else baseline(llms, mode, 'llms (off)');
  });

  it('unknown hosts', async () => {
    const r = await send(mode, 'https://nobody.test/');
    expect(r.status).toBe(404);
    baseline(r, mode, 'unknown host');
  });

  it('admin shell: strict policy, no inline script', async () => {
    const r = await admin('/admin/');
    expect([200, 503]).toContain(r.status);
    baseline(r, mode, 'shell');
    expect(r.headers.get('x-frame-options')).toBe('DENY');
    const d = directives(r.headers.get('content-security-policy'));
    expect(d.get('script-src')).toBe("'self' 'wasm-unsafe-eval'");
    expect(d.get('style-src')).toBe("'self'");
    expect(d.get('frame-ancestors')).toBe("'none'");
    expect(d.get('base-uri')).toBe("'none'");
    expect(d.get('object-src')).toBe("'none'");
    expect(d.has('sandbox')).toBe(false);
    expect(r.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    const missing = await admin('/admin/assets/nope.js');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-type')).not.toMatch(/html|javascript/);
  });

  it('admin API: JSON, errors, downloads and the import proxy', async () => {
    adminApi(await admin('/api/v1/health'), mode, 'health');
    adminApi(await admin('/api/v1/auth/me'), mode, '401');
    adminApi(await admin('/api/v1/nope'), mode, '404');
    adminApi(await admin('/api/v1/site/posts', { session: true, site: true }), mode, 'list');
    const csrf = await admin('/api/v1/site/posts', { method: 'POST', session: true, site: true });
    expect(csrf.status).toBe(403);
    adminApi(csrf, mode, 'csrf');
    const dl = await admin(`/api/v1/site/backups/${sites[mode].backup}/download`, {
      session: true,
      site: true,
    });
    expect(dl.status).toBe(200);
    adminApi(dl, mode, 'backup download');
    expect(dl.headers.get('content-disposition')).toMatch(/^attachment/);
    const proxy = await admin('/api/v1/site/imports/fetch?url=http%3A%2F%2F127.0.0.1%2Fa.svg', {
      session: true,
      site: true,
    });
    expect(proxy.status).toBe(400);
    adminApi(proxy, mode, 'proxy');
  });

  it('public hosts never serve the admin', async () => {
    const r = await pub('/admin/');
    expect(r.status).toBe(302);
    expect(r.headers.get('location')).toBe('https://admin.test/admin/');
  });
});
