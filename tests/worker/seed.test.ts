/**
 * The demo exports (seed/*.xml) imported into real sites through the importer, as an admin would in
 * Tools › Import: every page, archive, menu entry and internal link of the result answers 200.
 */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { type ImportClient, parseWxr, planImport, runImport } from '@masterpress/shared/import';
import { beforeAll, describe, expect, it } from 'vitest';
import BLOG from '../../seed/blog.xml?raw';
import BUSINESS from '../../seed/business.xml?raw';
import worker from '../../worker/src/index';
import { signUp } from './users';

type Client = Awaited<ReturnType<typeof signUp>>['client'];
let root: Client;
let rootId: number;

const api = (c: Client): ImportClient => ({
  async post<T>(path: string, body: unknown) {
    const r = await c.json<T>('POST', `/api/v1${path}`, body);
    if (r.status >= 400) throw Object.assign(new Error(JSON.stringify(r.body)), { status: r.status });
    return r.body;
  },
});

async function get(host: string, path: string) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://${host}${path}`, { redirect: 'manual' }) as Request<
      unknown,
      IncomingRequestCfProperties
    >,
    env,
    ctx,
  );
  const body = await res.text();
  await waitOnExecutionContext(ctx);
  return { status: res.status, body, location: res.headers.get('location') };
}

beforeAll(async () => {
  const u = await signUp({ email: 'root-seed@example.com', isSuperadmin: true });
  root = u.client;
  rootId = u.userId;
});

describe.each([
  ['blog', BLOG, 'seed-blog.test', 'Start with five pots'],
  ['business', BUSINESS, 'seed-business.test', 'walnut desk'],
] as const)('seed/%s.xml', (name, xml, host, expectText) => {
  let siteId: number;
  const paths = new Set<string>();

  it('imports completely', async () => {
    const s = await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
      name: `Seed ${name}`,
      handle: `seed-${name}`,
      primaryHostname: host,
    });
    siteId = s.body.site.id;
    root.site = siteId;
    const data = parseWxr(xml);
    const plan = planImport(data, {
      postTypes: ['post', 'page'],
      taxonomies: ['category', 'post_tag'],
      includeDrafts: false,
    });
    const report = await runImport({
      client: api(root),
      data,
      plan,
      file: `${name}.xml`,
      authorFor: () => rootId,
      uploadAttachment: async () => null,
    });
    expect(report.posts.errors).toEqual([]);
    expect(report.posts.created).toBe(plan.posts.length);
    expect(report.terms.errors).toEqual([]);
    expect(report.menus).toMatchObject({ created: 1, dropped: 0 });
    expect(report.warnings).toEqual({});
  }, 60_000);

  it('puts the imported menu in the header', async () => {
    const menus = await root.json<{ menus: Array<{ id: number; name: string }> }>(
      'GET',
      '/api/v1/site/menus',
    );
    const m = menus.body.menus.find((x) => x.name === 'Main')!;
    const full = await root.json<{ menu: { name: string }; items: unknown[] }>(
      'GET',
      `/api/v1/site/menus/${m.id}`,
    );
    const r = await root.json('PUT', `/api/v1/site/menus/${m.id}`, {
      name: full.body.menu.name,
      location: 'primary',
      items: full.body.items,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const home = await get(host, '/');
    expect(home.status).toBe(200);
    expect(home.body).toContain(expectText);
    for (const href of home.body.matchAll(/<a [^>]*href="(\/[^"#?]*)"/g)) paths.add(href[1]!);
    expect(paths.size).toBeGreaterThan(8);
  });

  it('every post, page, archive and menu link answers 200', async () => {
    for (const type of ['post', 'page']) {
      const r = await root.json<{ posts: Array<{ path: string }> }>(
        'GET',
        `/api/v1/site/posts?type=${type}&limit=50`,
      );
      expect(r.body.posts.length).toBeGreaterThan(2);
      for (const p of r.body.posts) if (p.path) paths.add(p.path);
    }
    const sitemap = await get(host, '/sitemap.xml');
    expect(sitemap.status).toBe(200);
    for (const path of paths) {
      const r = await get(host, path);
      expect(r.status, `${path} → ${r.location ?? ''}`).toBe(200);
    }
  });

  it('records no broken internal links', async () => {
    const db = env.DB;
    const links = await db
      .prepare('SELECT DISTINCT url AS href FROM links WHERE site_id = ? AND is_internal = 1')
      .bind(siteId)
      .all<{ href: string }>();
    if (name === 'blog') expect(links.results.length).toBeGreaterThan(5);
    for (const { href } of links.results) {
      const r = await get(host, href);
      expect(r.status, href).toBe(200);
    }
  });
});
