/**
 * A site whose content lives in a second D1 database (DB_2). Every feature runs against it once: the
 * network API, a full WordPress import, public pages, search, feeds, sitemaps, the admin APIs, a cron
 * tick and a backup. Afterwards no content row of the site may exist in DB and no control row in DB_2,
 * so a query sent to the wrong database fails here instead of in production.
 */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import {
  type ImportClient,
  type MediaRef,
  parseWxr,
  planImport,
  runImport,
  type WxrItem,
} from '@masterpress/shared/import';
import { beforeAll, describe, expect, it } from 'vitest';
import { tick } from '../../worker/src/cron';
import type { Fetcher } from '../../worker/src/cron/budget';
import worker from '../../worker/src/index';
import { hitMonitor } from '../../worker/src/seo/monitor';
import THEME_UNIT from '../fixtures/wxr/themeunittestdata.wordpress.xml?raw';
import { signUp } from './users';

type Client = Awaited<ReturnType<typeof signUp>>['client'];
let root: Client;
let rootId: number;
let editor: Client;
let siteId: number;
const HOST = 'shard.test';
const DB_2 = (env as unknown as { DB_2: D1Database }).DB_2;

const CONTROL_TABLES = [
  'sites',
  'domains',
  'users',
  'passkeys',
  'sessions',
  'invites',
  'memberships',
  'audit_log',
];
const CONTENT_TABLES = [
  'authors',
  'settings',
  'post_types',
  'taxonomies',
  'posts',
  'post_meta',
  'post_revisions',
  'terms',
  'post_terms',
  'media',
  'menus',
  'menu_items',
  'theme_parts',
  'redirects',
  'seo_meta',
  'links',
  'backups',
  'imports',
  'import_map',
];

const api = (c: Client): ImportClient => ({
  async post<T>(path: string, body: unknown) {
    const r = await c.json<T>('POST', `/api/v1${path}`, body);
    if (r.status >= 400) throw Object.assign(new Error(JSON.stringify(r.body)), { status: r.status });
    return r.body;
  },
});

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(64).fill(0)]);
const uploader =
  (c: Client) =>
  async (a: WxrItem): Promise<MediaRef | null> => {
    const f = new FormData();
    const name = (a.attachmentUrl ?? 'file.jpg').split('/').at(-1)!.replace(/\?.*$/, '');
    f.set('meta', JSON.stringify({ filename: name, alt: 'Alt', width: 800, height: 600 }));
    f.set('original', new Blob([JPEG]), name);
    const r = await c.upload<{ media: MediaRef }>('/api/v1/site/media', f);
    if (r.status !== 201) throw new Error(`upload ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.media;
  };

async function get(path: string) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://${HOST}${path}`, { redirect: 'manual' }) as Request<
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

const rows = async (db: D1Database, table: string, where = '') =>
  (await db.prepare(`SELECT count(*) AS n FROM ${table} ${where}`).first<{ n: number }>())!.n;

beforeAll(async () => {
  const r0 = await signUp({ email: 'root-shard@example.com', isSuperadmin: true });
  root = r0.client;
  rootId = r0.userId;
  const res = await root.json<{ site: { id: number; shard: string } }>('POST', '/api/v1/network/sites', {
    name: 'Shard Two',
    handle: 'shardtwo',
    primaryHostname: HOST,
    shard: 'DB_2',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  expect(res.body.site.shard).toBe('DB_2');
  siteId = res.body.site.id;
  root.site = siteId;
  editor = (await signUp({ email: 'shard-editor@example.com', siteId, role: 'editor' })).client;
  editor.site = siteId;
});

describe('a site on DB_2', () => {
  it('rejects an unbound shard', async () => {
    const r = await root.json('POST', '/api/v1/network/sites', {
      name: 'X',
      handle: 'xshard',
      shard: 'DB_7',
    });
    expect(r.status).toBe(400);
    expect(await rows(env.DB, 'sites', "WHERE handle = 'xshard'")).toBe(0);
  });

  it('lists bound shards with their site counts (superadmin only)', async () => {
    const r = await root.json<{ limitBytes: number; shards: Array<{ name: string; sites: number }> }>(
      'GET',
      '/api/v1/network/shards',
    );
    expect(r.status).toBe(200);
    const body = r.body;
    expect(body.limitBytes).toBe(500 * 1024 ** 2);
    expect(body.shards.map((s) => s.name)).toEqual(['DB', 'DB_2']);
    expect(body.shards.find((s) => s.name === 'DB_2')!.sites).toBe(1);
    expect((await editor.json('GET', '/api/v1/network/shards')).status).toBe(403);
  });

  it('keeps control rows in DB and content rows in DB_2', async () => {
    expect(await rows(env.DB, 'domains', `WHERE site_id = ${siteId}`)).toBe(1);
    expect(await rows(DB_2, 'post_types', `WHERE site_id = ${siteId}`)).toBe(2);
    expect(await rows(env.DB, 'post_types', `WHERE site_id = ${siteId}`)).toBe(0);
    expect((await get('/')).res.status).toBe(200);
  });

  it('imports a WordPress export', async () => {
    const data = parseWxr(THEME_UNIT);
    const plan = planImport(data, {
      postTypes: ['post', 'page'],
      taxonomies: ['category', 'post_tag'],
      includeDrafts: true,
    });
    const report = await runImport({
      client: api(root),
      data,
      plan,
      file: 'theme-unit.xml',
      authorFor: () => rootId,
      uploadAttachment: uploader(root),
    });
    expect(report.posts.errors).toEqual([]);
    expect(report.posts.created).toBeGreaterThan(40);
    expect(report.media.failed).toEqual([]);
  }, 120_000);

  it('serves pages, redirects, search, feeds and crawler files', async () => {
    const post = await get('/markup-image-alignment');
    expect(post.res.status).toBe(200);
    expect(post.body).toContain('Markup: Image Alignment');
    expect((await get('/level-1/level-2/level-3')).res.status).toBe(200);
    expect((await get('/category/parent/child-1/child-2')).res.status).toBe(200);
    const old = await get('/2013/01/10/markup-image-alignment');
    expect(old.res.status).toBe(301);
    expect(old.res.headers.get('location')).toMatch(/\/markup-image-alignment$/);
    expect((await get('/search?q=alignment')).body).toContain('Markup: Image Alignment');
    const feed = await get('/feed');
    expect(feed.res.status).toBe(200);
    expect(feed.body).toContain('<item>');
    const map = await get('/sitemap.xml');
    expect(map.res.status).toBe(200);
    expect(map.body).toContain('<sitemapindex');
    expect((await get('/sitemap-post-1.xml')).body).toContain('/markup-image-alignment');
    expect((await get('/robots.txt')).res.status).toBe(200);
    expect((await get('/llms.txt')).res.status).toBe(200);
    expect((await get('/no-such-page')).res.status).toBe(404);
  });

  it('serves the admin APIs', async () => {
    const paths = [
      '/api/v1/site/posts?type=post',
      '/api/v1/site/media',
      '/api/v1/site/terms?taxonomy=category',
      '/api/v1/site/taxonomies',
      '/api/v1/site/types',
      '/api/v1/site/menus',
      '/api/v1/site/members',
      '/api/v1/site/seo/snippet',
      '/api/v1/site/seo/link-suggestions?q=image',
      '/api/v1/site/redirects',
      '/api/v1/site/seo/404s',
      '/api/v1/site/seo/settings',
      '/api/v1/site/settings/reading',
      '/api/v1/site/backups',
      '/api/v1/site/links',
      '/api/v1/site/usage',
      '/api/v1/site/imports',
      '/api/v1/site/appearance',
    ];
    for (const p of paths) {
      const r = await root.json('GET', p);
      expect(r.status, `${p}: ${JSON.stringify(r.body).slice(0, 300)}`).toBe(200);
    }
    const sug = await root.json<{ suggestions: unknown[] }>(
      'GET',
      '/api/v1/site/seo/link-suggestions?q=image',
    );
    expect(sug.body.suggestions.length).toBeGreaterThan(0);
    const members = await root.json<{ members: Array<{ email: string }> }>('GET', '/api/v1/site/members');
    expect(members.body.members.map((m) => m.email)).toContain('shard-editor@example.com');

    const red = await editor.json('POST', '/api/v1/site/redirects', {
      source: '/old-shard',
      target: '/markup-image-alignment',
      status: 301,
    });
    expect(red.status, JSON.stringify(red.body)).toBe(201);
    expect((await get('/old-shard')).res.status).toBe(301);

    // 404s and redirect hits are counted in memory and flushed to the site's own shard.
    await get('/missing-on-shard');
    await hitMonitor.flush(env);
    hitMonitor.reset();
    expect(
      await rows(DB_2, 'not_found_log', `WHERE site_id = ${siteId} AND path = '/missing-on-shard'`),
    ).toBe(1);
    expect(
      await rows(DB_2, 'redirects', `WHERE site_id = ${siteId} AND source = '/old-shard' AND hits > 0`),
    ).toBe(1);
  });

  it('publishes scheduled posts and renders from the cron tick', async () => {
    const now = Math.floor(Date.now() / 1000);
    const r = await editor.json<{ post: { id: number } }>('POST', '/api/v1/site/posts', {
      type: 'post',
      title: 'Scheduled On Shard',
      status: 'scheduled',
      publishedAt: now + 600,
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Later.' }] }] },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await get('/scheduled-on-shard')).res.status).toBe(404);
    // No real network: external link checks get a stub answer.
    const fetcher: Fetcher = async () => new Response(null, { status: 200 });
    const out = await tick(env, now + 700, { fetcher });
    expect(out.published).toBeGreaterThanOrEqual(1);
    expect(out.linksChecked).toBeGreaterThan(0);
    await get('/scheduled-on-shard'); // the cached 404 is served stale once, then refreshed
    expect((await get('/scheduled-on-shard')).res.status).toBe(200);
  });

  it('runs a backup to completion', async () => {
    const start = await root.json<{ backup: { id: number; status: string } }>('POST', '/api/v1/site/backups');
    expect(start.status, JSON.stringify(start.body)).toBe(201);
    let b = start.body.backup;
    for (let i = 0; i < 50 && b.status === 'running'; i++)
      b = (await root.json<{ backup: typeof b }>('POST', `/api/v1/site/backups/${b.id}/step`)).body.backup;
    expect(b.status).toBe('done');
    const dl = await root.req('GET', `/api/v1/site/backups/${b.id}/download`);
    expect(dl.status).toBe(200);
    expect(await dl.text()).toContain('"t":"posts"');
  });

  it('a rename reaches the bylines on every shard', async () => {
    const gen = async () =>
      (await env.DB.prepare('SELECT render_generation AS g FROM sites WHERE id = ?')
        .bind(siteId)
        .first<{ g: number }>())!.g;
    const g0 = await gen();
    const r = await root.json('PATCH', `/api/v1/network/users/${rootId}`, { displayName: 'Renamed Root' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const a = await DB_2.prepare('SELECT display_name AS n FROM authors WHERE site_id = ? AND user_id = ?')
      .bind(siteId, rootId)
      .first<{ n: string }>();
    expect(a?.n).toBe('Renamed Root');
    expect(await gen()).toBe(g0 + 1);
    await get('/markup-image-alignment');
    expect((await get('/markup-image-alignment')).body).toContain('Renamed Root');
  });

  it('left no content in DB and no control rows in DB_2', async () => {
    for (const t of CONTENT_TABLES)
      expect(await rows(env.DB, t, `WHERE site_id = ${siteId}`), `DB.${t}`).toBe(0);
    for (const t of CONTROL_TABLES) expect(await rows(DB_2, t), `DB_2.${t}`).toBe(0);
    expect(await rows(DB_2, 'posts', `WHERE site_id = ${siteId}`)).toBeGreaterThan(40);
    expect(await rows(env.DB, 'audit_log', `WHERE site_id = ${siteId}`)).toBeGreaterThan(0);
  });
});
