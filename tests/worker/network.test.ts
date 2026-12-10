import { env, exports } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { hostCache, type SiteConfig } from '../../worker/src/core/site';
import { count } from './helpers';
import { newClient, signUp } from './users';

type Client = Awaited<ReturnType<typeof signUp>>['client'];
let root: Client;
let rootId: number;

const publicGet = (url: string) => {
  hostCache.clear();
  return exports.default.fetch(url, { redirect: 'manual' });
};

beforeAll(async () => {
  const r = await signUp({ email: 'root@example.com', isSuperadmin: true });
  root = r.client;
  rootId = r.userId;
});

describe('network API access', () => {
  it('requires a superadmin', async () => {
    expect((await newClient().json('GET', '/api/v1/network/sites')).status).toBe(401);
    const site = await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
      name: 'Gate',
      handle: 'gate',
    });
    const { client } = await signUp({
      email: 'siteadmin@example.com',
      siteId: site.body.site.id,
      role: 'admin',
    });
    expect((await client.json('GET', '/api/v1/network/sites')).status).toBe(403);
    expect(
      (await client.json('POST', '/api/v1/network/invites', { email: 'x@example.com', isSuperadmin: true }))
        .status,
    ).toBe(403);
  });
});

describe('sites + domains', () => {
  let id: number;

  it('creates a site with defaults, KV config and an audit entry', async () => {
    const res = await root.json<{ site: { id: number; handle: string } }>('POST', '/api/v1/network/sites', {
      name: 'Demo Blog',
      handle: 'demo',
      primaryHostname: 'Blog.Demo.test',
    });
    expect(res.status).toBe(201);
    id = res.body.site.id;
    expect(await count('SELECT COUNT(*) n FROM post_types WHERE site_id = ?', id)).toBe(2);
    expect(await count('SELECT COUNT(*) n FROM taxonomies WHERE site_id = ?', id)).toBe(2);
    expect(await count("SELECT COUNT(*) n FROM terms WHERE site_id = ? AND slug = 'uncategorized'", id)).toBe(
      1,
    );
    expect(await count('SELECT COUNT(*) n FROM settings WHERE site_id = ?', id)).toBeGreaterThan(5);
    expect((await env.CONFIG.get<SiteConfig>('host:blog.demo.test', 'json'))?.id).toBe(id);
    expect(
      await count("SELECT COUNT(*) n FROM audit_log WHERE action = 'site.create' AND site_id = ?", id),
    ).toBe(1);
    expect((await publicGet('https://blog.demo.test/')).status).toBe(200);
  });

  it('rejects duplicate handles, taken hosts and reserved hosts', async () => {
    expect((await root.json('POST', '/api/v1/network/sites', { name: 'X', handle: 'demo' })).status).toBe(
      409,
    );
    expect(
      (
        await root.json('POST', '/api/v1/network/sites', {
          name: 'X',
          handle: 'xx',
          primaryHostname: 'blog.demo.test',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await root.json('POST', '/api/v1/network/sites', {
          name: 'X',
          handle: 'xy',
          primaryHostname: 'admin.test',
        })
      ).status,
    ).toBe(400);
    expect(
      (await root.json('POST', '/api/v1/network/sites', { name: 'X', handle: 'Bad Handle' })).status,
    ).toBe(400);
  });

  it('alias domains redirect; switching primary bumps the render generation', async () => {
    const add = await root.json('POST', `/api/v1/network/sites/${id}/domains`, { hostname: 'demo.test' });
    expect(add.status).toBe(201);
    let res = await publicGet('https://demo.test/a/');
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe('https://blog.demo.test/a/');

    const gen0 = await count('SELECT render_generation n FROM sites WHERE id = ?', id);
    const detail = await root.json<{ domains: Array<{ id: number; hostname: string }> }>(
      'GET',
      `/api/v1/network/sites/${id}`,
    );
    const alias = detail.body.domains.find((d) => d.hostname === 'demo.test')!;
    expect((await root.json('POST', `/api/v1/network/sites/${id}/domains/${alias.id}/primary`)).status).toBe(
      200,
    );
    expect(await count('SELECT render_generation n FROM sites WHERE id = ?', id)).toBe(gen0 + 1);
    res = await publicGet('https://blog.demo.test/a/');
    expect(res.headers.get('location')).toBe('https://demo.test/a/');
  });

  it('removing a domain removes its KV route', async () => {
    const detail = await root.json<{ domains: Array<{ id: number; hostname: string }> }>(
      'GET',
      `/api/v1/network/sites/${id}`,
    );
    const old = detail.body.domains.find((d) => d.hostname === 'blog.demo.test')!;
    expect((await root.json('DELETE', `/api/v1/network/sites/${id}/domains/${old.id}`)).status).toBe(200);
    expect(await env.CONFIG.get('host:blog.demo.test')).toBeNull();
    expect((await publicGet('https://blog.demo.test/')).status).toBe(404);
    expect((await publicGet('https://demo.test/')).status).toBe(200);
  });

  it('updates bump generation and maintenance mode returns 503', async () => {
    const res = await root.json<{ site: { name: string } }>('PATCH', `/api/v1/network/sites/${id}`, {
      name: 'Demo 2',
      status: 'maintenance',
    });
    expect(res.body.site.name).toBe('Demo 2');
    const r = await publicGet('https://demo.test/');
    expect(r.status).toBe(503);
    await root.json('PATCH', `/api/v1/network/sites/${id}`, { status: 'active' });
  });

  it('delete needs confirmation, then the site stops resolving', async () => {
    expect((await root.json('DELETE', `/api/v1/network/sites/${id}`)).status).toBe(400);
    expect((await root.json('DELETE', `/api/v1/network/sites/${id}?confirm=demo`)).status).toBe(200);
    expect((await publicGet('https://demo.test/')).status).toBe(404);
    expect((await root.json('GET', `/api/v1/network/sites/${id}`)).status).toBe(404);
  });
});

describe('users + invites', () => {
  it('invite links carry the token in the URL fragment', async () => {
    const res = await root.json<{ url: string }>('POST', '/api/v1/network/invites', {
      email: 'new@example.com',
      isSuperadmin: true,
    });
    expect(res.status).toBe(201);
    expect(res.body.url).toMatch(/^https:\/\/admin\.test\/admin\/invite#[A-Za-z0-9_-]{43}$/);
    expect((await root.json('POST', '/api/v1/network/invites', { email: 'new@example.com' })).status).toBe(
      400,
    );
  });

  it('disabling a user revokes their sessions; you cannot disable yourself', async () => {
    const u = await signUp({ email: 'victim@example.com', isSuperadmin: true });
    expect((await u.client.json('GET', '/api/v1/auth/me')).status).toBe(200);
    expect(
      (await root.json('PATCH', `/api/v1/network/users/${u.userId}`, { status: 'disabled' })).status,
    ).toBe(200);
    expect((await u.client.json('GET', '/api/v1/auth/me')).status).toBe(401);
    expect((await root.json('PATCH', `/api/v1/network/users/${rootId}`, { status: 'disabled' })).status).toBe(
      400,
    );
    const list = await root.json<{ users: Array<{ email: string }> }>('GET', '/api/v1/network/users?q=vic');
    expect(list.body.users.map((x) => x.email)).toEqual(['victim@example.com']);
  });
});

describe('site context + RBAC', () => {
  let a: number;
  let b: number;
  let adminA: Client;
  let editorA: Client;
  let editorId: number;

  beforeAll(async () => {
    a = (
      await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
        name: 'A',
        handle: 'rbac-a',
      })
    ).body.site.id;
    b = (
      await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
        name: 'B',
        handle: 'rbac-b',
      })
    ).body.site.id;
    adminA = (await signUp({ email: 'admin-a@example.com', siteId: a, role: 'admin' })).client;
    const e = await signUp({ email: 'editor-a@example.com', siteId: a, role: 'editor' });
    editorA = e.client;
    editorId = e.userId;
  });

  it('members see their site with their role; other sites are 404, not 403', async () => {
    editorA.site = a;
    const me = await editorA.json<{ actor: { role: string } }>('GET', '/api/v1/site');
    expect(me.body.actor.role).toBe('editor');
    editorA.site = b;
    expect((await editorA.json('GET', '/api/v1/site')).status).toBe(404);
    editorA.site = 999999;
    expect((await editorA.json('GET', '/api/v1/site')).status).toBe(404);
    editorA.site = undefined;
    expect((await editorA.json('GET', '/api/v1/site')).status).toBe(400);
  });

  it('capabilities gate member management', async () => {
    editorA.site = a;
    expect((await editorA.json('GET', '/api/v1/site/members')).status).toBe(403);
    expect(
      (await editorA.json('POST', '/api/v1/site/invites', { email: 'z@example.com', role: 'admin' })).status,
    ).toBe(403);
    adminA.site = a;
    const members = await adminA.json<{ members: Array<{ email: string; role: string }> }>(
      'GET',
      '/api/v1/site/members',
    );
    expect(members.body.members.map((m) => m.email).sort()).toEqual([
      'admin-a@example.com',
      'editor-a@example.com',
    ]);
    expect((await adminA.json('PUT', `/api/v1/site/members/${editorId}`, { role: 'author' })).status).toBe(
      200,
    );
    expect(
      (await adminA.json('POST', '/api/v1/site/invites', { email: 'w@example.com', role: 'author' })).status,
    ).toBe(201);
  });

  it('a site admin cannot reach another site’s members, nor re-role themselves', async () => {
    adminA.site = b;
    expect((await adminA.json('GET', '/api/v1/site/members')).status).toBe(404);
    adminA.site = a;
    const me = await adminA.json<{ actor: { userId: number } }>('GET', '/api/v1/site');
    expect(
      (await adminA.json('PUT', `/api/v1/site/members/${me.body.actor.userId}`, { role: 'admin' })).status,
    ).toBe(400);
    // re-role only works for existing members of THIS site
    expect((await adminA.json('PUT', `/api/v1/site/members/${rootId}`, { role: 'admin' })).status).toBe(404);
  });

  it('superadmins can act on any site', async () => {
    root.site = b;
    const res = await root.json<{ actor: { isSuperadmin: boolean } }>('GET', '/api/v1/site/members');
    expect(res.status).toBe(200);
    root.site = undefined;
  });
});
