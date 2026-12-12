import { env, exports } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { sha256Hex } from '../../worker/src/auth/crypto';
import { createInvite } from '../../worker/src/auth/invites';
import { AdminClient, SoftAuthenticator } from './authenticator';
import { count, createSite } from './helpers';

const ORIGIN = 'https://admin.test';
const newClient = () => new AdminClient(exports.default);
const newAuth = () => new SoftAuthenticator('admin.test', ORIGIN);

async function acceptInvite(token: string, auth = newAuth(), client = newClient()) {
  const opts = await client.json<{ email: string; options: { challenge: string; user: { id: string } } }>(
    'POST',
    '/api/v1/auth/invite/options',
    { token },
  );
  expect(opts.status).toBe(200);
  const res = await client.json('POST', '/api/v1/auth/invite/verify', {
    token,
    displayName: 'Ada',
    response: await auth.register(opts.body.options),
  });
  return { client, auth, res, opts };
}

async function login(
  auth: SoftAuthenticator,
  client = newClient(),
  loginOpts: Parameters<SoftAuthenticator['login']>[1] = {},
) {
  const opts = await client.json<{ challenge: string }>('POST', '/api/v1/auth/login/options');
  const res = await client.json('POST', '/api/v1/auth/login/verify', {
    response: await auth.login(opts.body, loginOpts),
  });
  return { client, res };
}

let siteId: number;
let admin: { client: AdminClient; auth: SoftAuthenticator };

beforeAll(async () => {
  siteId = await createSite('authsite', ['auth.test']);
  const { token } = await createInvite(env.DB, { email: 'Ada@Example.com', isSuperadmin: true });
  const r = await acceptInvite(token);
  expect(r.res.status, JSON.stringify(r.res.body)).toBe(200);
  admin = r;
});

describe('invites + registration', () => {
  it('creates the user, stores the passkey and signs in', async () => {
    const me = await admin.client.json<{
      user: { email: string; isSuperadmin: boolean; displayName: string };
    }>('GET', '/api/v1/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.user).toMatchObject({ email: 'ada@example.com', isSuperadmin: true, displayName: 'Ada' });
    expect(await count('SELECT COUNT(*) n FROM passkeys')).toBe(1);
    expect(await count("SELECT COUNT(*) n FROM audit_log WHERE action = 'auth.invite_accepted'")).toBe(1);
  });

  it('session cookie is __Host-, HttpOnly, Secure, SameSite=Strict; D1 stores only the token hash', async () => {
    const c = newClient();
    const { token } = await createInvite(env.DB, { email: 'cookie@example.com' });
    const opts = await c.json<{ options: { challenge: string; user: { id: string } } }>(
      'POST',
      '/api/v1/auth/invite/options',
      { token },
    );
    const res = await c.req('POST', '/api/v1/auth/invite/verify', {
      token,
      response: await newAuth().register(opts.body.options),
    });
    const sc = res.headers.getSetCookie().find((s) => s.startsWith('__Host-mp_sess='))!;
    expect(sc).toMatch(/HttpOnly/);
    expect(sc).toMatch(/Secure/);
    expect(sc).toMatch(/SameSite=Strict/);
    expect(sc).toMatch(/Path=\//);
    const tokenValue = c.cookies.get('__Host-mp_sess')!;
    expect(await count('SELECT COUNT(*) n FROM sessions WHERE id = ?', tokenValue)).toBe(0);
    expect(await count('SELECT COUNT(*) n FROM sessions WHERE id = ?', await sha256Hex(tokenValue))).toBe(1);
  });

  it('invites are single-use and expire', async () => {
    const { token } = await createInvite(env.DB, { email: 'once@example.com' });
    const first = await acceptInvite(token);
    expect(first.res.status).toBe(200);
    const again = await newClient().json('POST', '/api/v1/auth/invite/options', { token });
    expect(again.status).toBe(410);

    const expired = await createInvite(env.DB, { email: 'late@example.com' }, -1);
    expect(
      (await newClient().json('POST', '/api/v1/auth/invite/options', { token: expired.token })).status,
    ).toBe(410);
  });

  it('a site invite grants the membership role', async () => {
    const { token } = await createInvite(env.DB, { email: 'ed@example.com', siteId, role: 'editor' });
    const { client } = await acceptInvite(token);
    const me = await client.json<{ sites: Array<{ id: number; role: string }> }>('GET', '/api/v1/auth/me');
    expect(me.body.sites).toEqual([expect.objectContaining({ id: siteId, role: 'editor' })]);
  });

  it('rejects registration from the wrong origin and challenges for a different invite', async () => {
    const a = await createInvite(env.DB, { email: 'o1@example.com' });
    const c = newClient();
    const opts = await c.json<{ options: { challenge: string; user: { id: string } } }>(
      'POST',
      '/api/v1/auth/invite/options',
      { token: a.token },
    );
    const bad = await c.json('POST', '/api/v1/auth/invite/verify', {
      token: a.token,
      response: await newAuth().register(opts.body.options, { origin: 'https://evil.test' }),
    });
    expect(bad.status).toBe(400);

    const b = await createInvite(env.DB, { email: 'o2@example.com' });
    const c2 = newClient();
    const optsA = await c2.json<{ options: { challenge: string; user: { id: string } } }>(
      'POST',
      '/api/v1/auth/invite/options',
      { token: a.token },
    );
    const mixed = await c2.json('POST', '/api/v1/auth/invite/verify', {
      token: b.token,
      response: await newAuth().register(optsA.body.options),
    });
    expect(mixed.status).toBe(400);
    expect(
      await count(
        'SELECT COUNT(*) n FROM invites WHERE used_at IS NOT NULL AND email IN (?, ?)',
        'o1@example.com',
        'o2@example.com',
      ),
    ).toBe(0);
  });
});

describe('login', () => {
  it('signs in with a discoverable passkey and bumps the counter', async () => {
    const { client, res } = await login(admin.auth);
    expect(res.status).toBe(200);
    expect((await client.json('GET', '/api/v1/auth/me')).status).toBe(200);
    expect(await count('SELECT sign_count n FROM passkeys WHERE id = ?', admin.auth.id)).toBeGreaterThan(0);
  });

  it('rejects wrong origin, missing user verification, unknown credential and counter rollback', async () => {
    expect((await login(admin.auth, newClient(), { origin: 'https://evil.test' })).res.status).toBe(401);
    expect((await login(admin.auth, newClient(), { flags: 0x01 })).res.status).toBe(401);
    const stranger = newAuth();
    await stranger.register({ challenge: 'x', user: { id: 'x' } });
    expect((await login(stranger)).res.status).toBe(401);
    expect((await login(admin.auth, newClient(), { counter: 1 })).res.status).toBe(401);
  });

  it('a challenge can’t be replayed, nor used without its cookie', async () => {
    const c = newClient();
    const opts = await c.json<{ challenge: string }>('POST', '/api/v1/auth/login/options');
    const chal = c.cookies.get('__Host-mp_chal')!;
    const assertion = await admin.auth.login(opts.body);
    expect((await c.json('POST', '/api/v1/auth/login/verify', { response: assertion })).status).toBe(200);

    const attacker = newClient();
    attacker.cookies.set('__Host-mp_chal', chal);
    // even with a fresh counter value, the burned challenge is refused
    const replay = await admin.auth.login(opts.body);
    expect((await attacker.json('POST', '/api/v1/auth/login/verify', { response: replay })).status).toBe(400);
    expect((await newClient().json('POST', '/api/v1/auth/login/verify', { response: replay })).status).toBe(
      400,
    );
  });

  it('tampered challenge cookies are rejected', async () => {
    const c = newClient();
    const opts = await c.json<{ challenge: string }>('POST', '/api/v1/auth/login/options');
    const v = c.cookies.get('__Host-mp_chal')!;
    c.cookies.set('__Host-mp_chal', `${v.slice(0, -2)}AA`);
    expect(
      (await c.json('POST', '/api/v1/auth/login/verify', { response: await admin.auth.login(opts.body) }))
        .status,
    ).toBe(400);
  });

  it('disabled users can’t sign in and lose their sessions', async () => {
    const { token } = await createInvite(env.DB, { email: 'gone@example.com' });
    const u = await acceptInvite(token);
    await env.DB.prepare("UPDATE users SET status = 'disabled' WHERE email = 'gone@example.com'").run();
    expect((await u.client.json('GET', '/api/v1/auth/me')).status).toBe(401);
    expect((await login(u.auth)).res.status).toBe(401);
  });

  it('logout revokes the session server-side', async () => {
    const { client } = await login(admin.auth);
    const stolen = client.cookies.get('__Host-mp_sess')!;
    expect((await client.json('POST', '/api/v1/auth/logout')).status).toBe(200);
    const thief = newClient();
    thief.cookies.set('__Host-mp_sess', stolen);
    expect((await thief.json('GET', '/api/v1/auth/me')).status).toBe(401);
    const logged = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auth.logout' AND user_id = (SELECT user_id FROM passkeys WHERE id = ?)",
    )
      .bind(admin.auth.id)
      .first<{ n: number }>();
    expect(logged!.n).toBeGreaterThan(0);
  });

  it('expired and idle sessions are rejected', async () => {
    const { client } = await login(admin.auth);
    const id = await sha256Hex(client.cookies.get('__Host-mp_sess')!);
    await env.DB.prepare('UPDATE sessions SET last_seen_at = last_seen_at - 8 * 86400 WHERE id = ?')
      .bind(id)
      .run();
    expect((await client.json('GET', '/api/v1/auth/me')).status).toBe(401);
  });
});

describe('passkey management', () => {
  it('adds a second passkey, refuses to delete the last one', async () => {
    const { token } = await createInvite(env.DB, { email: 'pk@example.com' });
    const u = await acceptInvite(token);
    expect((await u.client.json('DELETE', `/api/v1/auth/passkeys/${u.auth.id}`)).status).toBe(409);

    const second = newAuth();
    const opts = await u.client.json<{
      challenge: string;
      user: { id: string };
      excludeCredentials: Array<{ id: string }>;
    }>('POST', '/api/v1/auth/passkeys/options');
    expect(opts.body.excludeCredentials.map((c) => c.id)).toEqual([u.auth.id]);
    const added = await u.client.json('POST', '/api/v1/auth/passkeys/verify', {
      nickname: 'Laptop',
      response: await second.register(opts.body),
    });
    expect(added.status).toBe(200);
    const list = await u.client.json<{ passkeys: unknown[] }>('GET', '/api/v1/auth/passkeys');
    expect(list.body.passkeys).toHaveLength(2);
    expect((await u.client.json('DELETE', `/api/v1/auth/passkeys/${u.auth.id}`)).status).toBe(200);
    expect((await login(second)).res.status).toBe(200);
    // another user's passkey can't be deleted
    expect((await u.client.json('DELETE', `/api/v1/auth/passkeys/${admin.auth.id}`)).status).toBe(409);
  });
});

describe('CSRF and throttling', () => {
  it('mutations need the admin Origin, X-MP-Request and same-origin fetch metadata', async () => {
    const c = newClient();
    expect(
      (await c.req('POST', '/api/v1/auth/login/options', undefined, { 'x-mp-request': '' })).status,
    ).toBe(403);
    expect(
      (await c.req('POST', '/api/v1/auth/login/options', undefined, { origin: 'https://evil.test' })).status,
    ).toBe(403);
    expect(
      (await c.req('POST', '/api/v1/auth/login/options', undefined, { 'sec-fetch-site': 'cross-site' }))
        .status,
    ).toBe(403);
    expect(
      (await c.req('GET', '/api/v1/health', undefined, { 'x-mp-request': '', origin: 'https://evil.test' }))
        .status,
    ).toBe(200);
  });

  it('admin responses are never cached', async () => {
    const res = await newClient().req('GET', '/api/v1/health');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
  });

  it('rate-limits auth attempts per IP', async () => {
    const c = newClient();
    let last: Response | undefined;
    for (let i = 0; i < 31; i++)
      last = await c.req('POST', '/api/v1/auth/login/options', undefined, {
        'cf-connecting-ip': '198.51.100.9',
      });
    expect(last!.status).toBe(429);
    expect(Number(last!.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(
      (await c.req('POST', '/api/v1/auth/login/options', undefined, { 'cf-connecting-ip': '198.51.100.10' }))
        .status,
    ).toBe(200);
    expect(await count("SELECT COUNT(*) n FROM auth_throttle WHERE key LIKE '%198.51.100%'")).toBe(0); // IPs are hashed
  });

  it('unauthenticated requests get 401, not data', async () => {
    expect((await newClient().json('GET', '/api/v1/auth/me')).status).toBe(401);
    expect((await newClient().json('GET', '/api/v1/auth/passkeys')).status).toBe(401);
  });
});
