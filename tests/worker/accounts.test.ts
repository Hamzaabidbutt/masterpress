/** Who may change an account's sign-in, the lockout, password-reset email, and connecting a domain. */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminApp } from '../../worker/src/api';
import { createInvite } from '../../worker/src/auth/invites';
import worker from '../../worker/src/index';
import { AdminClient } from './authenticator';
import { count } from './helpers';
import { newClient, signUp } from './users';

const PW = 'correct horse battery staple';
let owner: Awaited<ReturnType<typeof signUp>>;
let siteAdmin: Awaited<ReturnType<typeof signUp>>['client'];
let siteId: number;
let domainSite: number;

/** A client of a server with extra settings (email, Cloudflare token). */
function clientWith(extra: Record<string, unknown>) {
  const waits: Promise<unknown>[] = [];
  const client = new AdminClient({
    async fetch(url, init) {
      const ctx = createExecutionContext();
      const res = await adminApp.fetch(new Request(url, init), { ...env, ...extra } as typeof env, ctx);
      waits.push(waitOnExecutionContext(ctx));
      return res;
    },
  });
  return { client, settle: () => Promise.all(waits) };
}

beforeAll(async () => {
  owner = await signUp({ email: 'owner@example.com', isSuperadmin: true });
  const mk = async (name: string, handle: string) =>
    (await owner.client.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', { name, handle }))
      .body.site.id;
  siteId = await mk('Accounts', 'accounts');
  domainSite = await mk('Domains', 'domains-site');
  siteAdmin = (await signUp({ email: 'site-admin@example.com', siteId, role: 'admin' })).client;
  siteAdmin.site = siteId;
});
afterEach(() => vi.unstubAllGlobals());

const tokenOf = (url: string) => url.split('#')[1]!;

describe('invites for accounts that already exist', () => {
  it('a site admin cannot use one to take over the owner’s account', async () => {
    const inv = await siteAdmin.json<{ url: string }>('POST', '/api/v1/site/invites', {
      email: 'owner@example.com',
      role: 'author',
    });
    const token = tokenOf(inv.body.url);
    const thief = newClient();
    const info = await thief.json('POST', '/api/v1/auth/invite/info', { token });
    expect(info.body).toMatchObject({ mode: 'join', email: 'owner@example.com', signedInAs: null });
    expect((await thief.json('POST', '/api/v1/auth/invite/options', { token })).status).toBe(409);
    expect((await thief.json('POST', '/api/v1/auth/invite/password', { token, password: PW })).status).toBe(
      409,
    );
    expect((await thief.json('POST', '/api/v1/auth/invite/join', { token })).status).toBe(401);
    // Not with another account either.
    expect((await siteAdmin.json('POST', '/api/v1/auth/invite/join', { token })).status).toBe(403);
    expect(
      await count(
        'SELECT count(*) n FROM users WHERE email = ? AND password_hash IS NOT NULL',
        'owner@example.com',
      ),
    ).toBe(0);

    // The account's own holder can accept, once, and keeps their sign-in.
    expect((await owner.client.json('POST', '/api/v1/auth/invite/join', { token })).status).toBe(200);
    expect(
      await count(
        "SELECT count(*) n FROM memberships WHERE site_id = ? AND user_id = ? AND role = 'author'",
        siteId,
        owner.userId,
      ),
    ).toBe(1);
    expect((await owner.client.json('POST', '/api/v1/auth/invite/join', { token })).status).toBe(410);
  });

  it('a new person still creates an account from a site admin’s invite', async () => {
    const inv = await siteAdmin.json<{ url: string; emailed: boolean }>('POST', '/api/v1/site/invites', {
      email: 'fresh@example.com',
      role: 'author',
    });
    expect(inv.body.emailed).toBe(false);
    const c = newClient();
    const token = tokenOf(inv.body.url);
    expect((await c.json('POST', '/api/v1/auth/invite/info', { token })).body).toMatchObject({
      mode: 'create',
    });
    expect((await c.json('POST', '/api/v1/auth/invite/password', { token, password: PW })).status).toBe(200);
  });
});

describe('sign-in limit', () => {
  it('counts wrong passwords only: signing in often never locks an account', async () => {
    const { token } = await createInvite(env.DB, { email: 'often@example.com', siteId, role: 'author' });
    await newClient().json('POST', '/api/v1/auth/invite/password', { token, password: PW });
    const login = (password: string) =>
      newClient().json('POST', '/api/v1/auth/login/password', { email: 'often@example.com', password });
    for (let i = 0; i < 14; i++) expect((await login(PW)).status).toBe(200);
    for (let i = 0; i < 10; i++) expect((await login('wrong wrong wrong')).status).toBe(401);
    expect((await login(PW)).status).toBe(429);
  });
});

describe('email', () => {
  const mail = { RESEND_API_KEY: 'k', MAIL_FROM: 'masterPress <no-reply@example.com>' };
  it('sends a reset link that works once, and does not say whether an address exists', async () => {
    const sent: { to: string[]; text: string }[] = [];
    vi.stubGlobal('fetch', async (u: string, init: RequestInit) => {
      expect(u).toBe('https://api.resend.com/emails');
      sent.push(JSON.parse(init.body as string));
      return Response.json({ id: '1' });
    });
    expect((await newClient().json('GET', '/api/v1/auth/options')).body).toEqual({ passwordReset: false });
    expect((await newClient().json('POST', '/api/v1/auth/password/forgot', { email: 'a@b.co' })).status).toBe(
      404,
    );

    const { client, settle } = clientWith(mail);
    expect((await client.json('GET', '/api/v1/auth/options')).body).toEqual({ passwordReset: true });
    const ghost = await client.json('POST', '/api/v1/auth/password/forgot', { email: 'ghost@example.com' });
    const real = await client.json('POST', '/api/v1/auth/password/forgot', { email: 'fresh@example.com' });
    await settle();
    expect(ghost.body).toEqual(real.body);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toEqual(['fresh@example.com']);
    const token = /invite#([\w-]{43})/.exec(sent[0]!.text)![1]!;
    const c = newClient();
    expect((await c.json('POST', '/api/v1/auth/invite/info', { token })).body).toMatchObject({
      mode: 'reset',
    });
    const set = () =>
      c.json('POST', '/api/v1/auth/invite/password', { token, password: 'a whole new passphrase' });
    expect((await set()).status).toBe(200);
    expect((await set()).status).toBe(410);
    expect(
      await count(
        "SELECT count(*) n FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = 'fresh@example.com' AND m.role = 'author'",
      ),
    ).toBe(1);
  });
});

describe('connecting a domain', () => {
  it('counts a domain as connected once a visit arrives on it, and gives the admin its address', async () => {
    const id = (
      await owner.client.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
        name: 'By hand',
        handle: 'by-hand',
        primaryHostname: 'by-hand.example.com',
      })
    ).body.site.id;
    const origin = async () =>
      (
        await owner.client.json<{ sites: Array<{ id: number; origin: string | null }> }>(
          'GET',
          '/api/v1/auth/me',
        )
      ).body.sites.find((s) => s.id === id)?.origin;
    expect(await origin()).toBeNull();
    const ctx = createExecutionContext();
    await worker.fetch!(new Request('https://by-hand.example.com/') as never, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(await origin()).toBe('https://by-hand.example.com');
  });

  const token = { CF_API_TOKEN: 't', CF_ACCOUNT_ID: 'acc' };
  const add = async (client: AdminClient, hostname: string) =>
    client.json<{ status: string; connect: { state: string; reason?: string } }>(
      'POST',
      `/api/v1/network/sites/${domainSite}/domains`,
      { hostname },
    );
  function as(extra: Record<string, unknown>) {
    const { client } = clientWith(extra);
    client.cookies = owner.client.cookies;
    return client;
  }

  it('without a token leaves the steps to the person', async () => {
    const r = await add(as({}), 'plain.example.org');
    expect(r.body).toMatchObject({ status: 'pending', connect: { state: 'manual' } });
  });

  it('with a token attaches the hostname to this Worker, and explains what is missing', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (u: string, init: RequestInit = {}) => {
      const url = new URL(u);
      calls.push(`${init.method ?? 'GET'} ${url.pathname}${url.search}`);
      if (url.pathname.endsWith('/zones'))
        return Response.json({
          success: true,
          result: url.searchParams.get('name') === 'example.net' ? [{ id: 'z1', status: 'active' }] : [],
        });
      if (init.method === 'PUT') {
        expect(JSON.parse(init.body as string)).toMatchObject({
          hostname: 'blog.example.net',
          service: 'masterpress',
          zone_id: 'z1',
        });
        return Response.json({ success: true, result: {} });
      }
      return Response.json({ success: false }, { status: 500 });
    });
    const r = await add(as(token), 'blog.example.net');
    expect(r.body).toMatchObject({ status: 'active', connect: { state: 'connected' } });
    expect(calls.at(-1)).toBe('PUT /client/v4/accounts/acc/workers/domains');
    const no = await add(as(token), 'elsewhere.example.com');
    expect(no.body.connect.state).toBe('failed');
    expect(no.body.connect.reason).toMatch(/not in your Cloudflare account/);
  });
});
