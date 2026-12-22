import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { fetchCimd, getClient, redirectMatches, validRedirectUri } from '../../worker/src/oauth/clients';
import {
  authorizeQuery,
  BASE,
  type Client,
  connect,
  form,
  LOOPBACK,
  pkce,
  RESOURCE,
  register,
  token,
  worker,
} from './oauth';
import { newClient, signUp } from './users';

let user: Client;
let userId: number;

const mcpList = (access: string) =>
  worker('/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${access}`,
      'content-type': 'application/json',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });

beforeAll(async () => {
  const s = await signUp({ email: 'oauth-user@example.com', isSuperadmin: false });
  user = s.client;
  userId = s.userId;
});

describe('metadata', () => {
  it('publishes authorization server and protected resource metadata', async () => {
    const as = await worker('/.well-known/oauth-authorization-server');
    expect(as.status).toBe(200);
    expect(as.headers.get('access-control-allow-origin')).toBe('*');
    const m = (await as.json()) as Record<string, unknown>;
    expect(m).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/oauth/authorize`,
      token_endpoint: `${BASE}/oauth/token`,
      registration_endpoint: `${BASE}/oauth/register`,
      code_challenge_methods_supported: ['S256'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    for (const path of [
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-protected-resource',
    ]) {
      const pr = (await (await worker(path)).json()) as Record<string, unknown>;
      expect(pr).toMatchObject({ resource: RESOURCE, authorization_servers: [BASE] });
    }
    const pre = await worker('/oauth/token', { method: 'OPTIONS' });
    expect(pre.status).toBe(204);
  });
});

describe('client registration', () => {
  it('validates redirect URIs', () => {
    expect(validRedirectUri('https://app.example/cb')).toBe(true);
    expect(validRedirectUri('http://localhost:9999/cb')).toBe(true);
    expect(validRedirectUri('cursor://anysphere.cursor-mcp/oauth/callback')).toBe(true);
    expect(validRedirectUri('http://app.example/cb')).toBe(false);
    expect(validRedirectUri('javascript:alert(1)')).toBe(false);
    expect(validRedirectUri('data:text/html,x')).toBe(false);
    expect(validRedirectUri('https://app.example/cb#frag')).toBe(false);
    expect(validRedirectUri('https://user:pw@app.example/cb')).toBe(false);
    // Loopback redirects may come back on any port (RFC 8252).
    expect(redirectMatches(['http://127.0.0.1/cb'], 'http://127.0.0.1:5555/cb')).toBe(true);
    expect(redirectMatches(['http://127.0.0.1/cb'], 'http://127.0.0.1:5555/other')).toBe(false);
    expect(redirectMatches(['https://app.example/cb'], 'https://app.example/cb2')).toBe(false);
  });

  it('registers public and confidential clients, and rejects bad metadata', async () => {
    const pub = await register();
    expect(pub.status).toBe(201);
    expect(pub.body.client_id).toMatch(/^mpc_/);
    expect(pub.body.client_secret).toBeUndefined();
    const conf = await register({ token_endpoint_auth_method: 'client_secret_basic' });
    expect(conf.body.client_secret).toMatch(/^mp_cs_/);
    const row = await env.DB.prepare('SELECT secret_hash FROM oauth_clients WHERE id = ?')
      .bind(conf.body.client_id)
      .first<{ secret_hash: string }>();
    expect(row!.secret_hash).not.toContain(conf.body.client_secret);
    expect((await register({ redirect_uris: ['javascript:alert(1)'] })).body.error).toBe(
      'invalid_redirect_uri',
    );
    expect((await register({ grant_types: ['client_credentials'] })).body.error).toBe(
      'invalid_client_metadata',
    );
  });

  it('throttles registrations per address', async () => {
    const ip = crypto.randomUUID();
    for (let i = 0; i < 10; i++) expect((await register({}, ip)).status).toBe(201);
    expect((await register({}, ip)).status).toBe(429);
  });
});

describe('client ID metadata documents', () => {
  const id = 'https://agent.example/oauth/client.json';
  const doc = {
    client_id: id,
    client_name: 'Agent',
    redirect_uris: [LOOPBACK],
    client_uri: 'https://agent.example',
  };
  const fake =
    (body: unknown, status = 200) =>
    async () =>
      new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

  it('fetches, validates and caches the document', async () => {
    let calls = 0;
    const f = (async () => {
      calls++;
      return new Response(JSON.stringify(doc));
    }) as unknown as typeof fetch;
    const c = await getClient(env.DB, id, { allowFetch: true, fetcher: f });
    expect(c).toMatchObject({
      id,
      kind: 'cimd',
      name: 'Agent',
      redirectUris: [LOOPBACK],
      authMethod: 'none',
    });
    await getClient(env.DB, id, { allowFetch: true, fetcher: f });
    expect(calls).toBe(1);
    // The token endpoint never fetches.
    expect(await getClient(env.DB, 'https://other.example/c.json', { allowFetch: false })).toBeNull();
  });

  it('rejects documents that do not match, private addresses, redirects and oversize bodies', async () => {
    const f = (r: () => Promise<Response>) => r as unknown as typeof fetch;
    await expect(
      fetchCimd(id, f(fake({ ...doc, client_id: 'https://evil.example/c.json' }))),
    ).rejects.toThrow(/do not match/);
    await expect(fetchCimd(id, f(fake({ ...doc, redirect_uris: ['javascript:x'] })))).rejects.toThrow();
    await expect(fetchCimd(id, f(fake(doc, 302)))).rejects.toThrow(/302/);
    await expect(fetchCimd(id, f(fake('x'.repeat(20_000))))).rejects.toThrow(/too large/);
    await expect(
      fetchCimd(id, f(fake({ ...doc, token_endpoint_auth_method: 'private_key_jwt' }))),
    ).rejects.toThrow(/does not support/);
    await expect(fetchCimd('https://127.0.0.1/c.json', f(fake(doc)))).rejects.toThrow(/not a valid address/);
    await expect(fetchCimd('https://agent.example/', f(fake(doc)))).rejects.toThrow(/not a valid address/);
  });
});

describe('authorization endpoint', () => {
  let clientId: string;
  let challenge: string;
  beforeAll(async () => {
    clientId = (await register()).body.client_id!;
    challenge = (await pkce()).challenge;
  });
  const go = (p: Record<string, string | undefined>) =>
    worker(`/oauth/authorize?${authorizeQuery(p)}`, { redirect: 'manual' });

  it('shows an error page, never a redirect, until client and redirect_uri check out', async () => {
    const unknown = await go({ response_type: 'code', client_id: 'mpc_nope', redirect_uri: LOOPBACK });
    expect(unknown.status).toBe(400);
    expect(unknown.headers.get('content-type')).toContain('text/html');
    const wrongRedirect = await go({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: 'https://evil.example/cb',
    });
    expect(wrongRedirect.status).toBe(400);
    expect(await wrongRedirect.text()).toContain('did not register');
  });

  it('sends later errors back to the app with state and iss', async () => {
    const noPkce = await go({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: LOOPBACK,
      state: 's1',
    });
    expect(noPkce.status).toBe(302);
    const u = new URL(noPkce.headers.get('location')!);
    expect(u.origin + u.pathname).toBe(LOOPBACK);
    expect(u.searchParams.get('error')).toBe('invalid_request');
    expect(u.searchParams.get('state')).toBe('s1');
    expect(u.searchParams.get('iss')).toBe(BASE);
    const badScope = await go({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: LOOPBACK,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'admin:everything',
    });
    expect(new URL(badScope.headers.get('location')!).searchParams.get('error')).toBe('invalid_scope');
    const badResource = await go({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: LOOPBACK,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: 'https://other.example/mcp',
    });
    expect(new URL(badResource.headers.get('location')!).searchParams.get('error')).toBe('invalid_target');
  });

  it('hands a valid request to the consent page', async () => {
    const q = {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: LOOPBACK,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'abc',
      resource: RESOURCE,
    };
    const ok = await go(q);
    expect(ok.status).toBe(302);
    expect(ok.headers.get('location')).toBe(`/admin/connect?${authorizeQuery(q)}`);
  });
});

describe('consent and tokens', () => {
  it('needs a passkey session to see or approve a request', async () => {
    const anon = newClient();
    expect((await anon.json('GET', '/api/v1/oauth/request?client_id=x')).status).toBe(401);
    expect((await anon.json('POST', '/api/v1/oauth/approve', { params: '' })).status).toBe(401);
  });

  it('describes the request to the user', async () => {
    const clientId = (await register({ client_name: 'Writer Bot' })).body.client_id!;
    const { challenge } = await pkce();
    const q = authorizeQuery({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: LOOPBACK,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    const r = await user.json<Record<string, unknown>>('GET', `/api/v1/oauth/request?${q}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      client: { name: 'Writer Bot', verifiedHost: null },
      redirectTo: '127.0.0.1:33418',
      level: 'manage',
    });
    const deny = await user.json<{ redirect: string }>('POST', '/api/v1/oauth/deny', { params: q });
    expect(new URL(deny.body.redirect).searchParams.get('error')).toBe('access_denied');
  });

  it('issues audience-bound tokens with the approved scope, and audits the approval', async () => {
    const t = await connect(user, 'read');
    expect(t.access).toMatch(/^mp_at_/);
    expect(t.refresh).toMatch(/^mp_rt_/);
    expect(t.scope).toBe('content:read');
    const stored = await env.DB.prepare('SELECT COUNT(*) n FROM oauth_tokens WHERE token_hash = ?')
      .bind(t.access)
      .first<{ n: number }>();
    expect(stored!.n).toBe(0); // hashes only
    expect((await mcpList(t.access)).status).toBe(200);
    const a = await env.DB.prepare(
      "SELECT meta FROM audit_log WHERE user_id = ? AND action = 'oauth.authorize' ORDER BY id DESC LIMIT 1",
    )
      .bind(userId)
      .first<{ meta: string }>();
    expect(JSON.parse(a!.meta)).toMatchObject({ client: 'Test Agent', scope: 'content:read' });
  });

  it('rejects a wrong verifier, redirect_uri or resource, and a reused code revokes the grant', async () => {
    const clientId = (await register()).body.client_id!;
    const { verifier, challenge } = await pkce();
    const approve = async () => {
      const params = authorizeQuery({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: LOOPBACK,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      const r = await user.json<{ redirect: string }>('POST', '/api/v1/oauth/approve', {
        params,
        access: 'write',
      });
      return new URL(r.body.redirect).searchParams.get('code')!;
    };
    const base = { grant_type: 'authorization_code', redirect_uri: LOOPBACK, client_id: clientId };
    expect((await token({ ...base, code: await approve(), code_verifier: 'x'.repeat(43) })).body.error).toBe(
      'invalid_grant',
    );
    expect(
      (
        await token({
          ...base,
          code: await approve(),
          code_verifier: verifier,
          redirect_uri: 'http://127.0.0.1/x',
        })
      ).body.error,
    ).toBe('invalid_grant');
    expect(
      (
        await token({
          ...base,
          code: await approve(),
          code_verifier: verifier,
          resource: 'https://admin.test/other',
        })
      ).body.error,
    ).toBe('invalid_target');
    const other = (await register()).body.client_id!;
    expect(
      (await token({ ...base, client_id: other, code: await approve(), code_verifier: verifier })).body.error,
    ).toBe('invalid_grant');

    const code = await approve();
    const first = await token({ ...base, code, code_verifier: verifier });
    expect(first.status).toBe(200);
    expect(first.body.scope).toBe('content:read content:write');
    expect(first.res.headers.get('cache-control')).toBe('no-store');
    const again = await token({ ...base, code, code_verifier: verifier });
    expect(again.body.error).toBe('invalid_grant');
    // The replay ended the connection the first exchange created.
    expect((await mcpList(first.body.access_token!)).status).toBe(401);
  });

  it('rotates refresh tokens and revokes the connection when an old one is replayed', async () => {
    const t = await connect(user, 'write');
    const next = await token({
      grant_type: 'refresh_token',
      refresh_token: t.refresh,
      client_id: t.clientId,
    });
    expect(next.status).toBe(200);
    expect(next.body.refresh_token).not.toBe(t.refresh);
    expect(next.body.scope).toBe('content:read content:write');
    // Within the grace window a retry is tolerated.
    const retry = await token({
      grant_type: 'refresh_token',
      refresh_token: t.refresh,
      client_id: t.clientId,
    });
    expect(retry.status).toBe(200);
    // Later, the same token means it leaked.
    await env.DB.prepare('UPDATE oauth_tokens SET used_at = used_at - 120 WHERE used_at IS NOT NULL').run();
    const replay = await token({
      grant_type: 'refresh_token',
      refresh_token: t.refresh,
      client_id: t.clientId,
    });
    expect(replay.body.error).toBe('invalid_grant');
    expect((await mcpList(next.body.access_token!)).status).toBe(401);
    // No scope widening on refresh.
    const r = await connect(user, 'read');
    expect(
      (
        await token({
          grant_type: 'refresh_token',
          refresh_token: r.refresh,
          client_id: r.clientId,
          scope: 'content:write',
        })
      ).body.error,
    ).toBe('invalid_scope');
  });

  it('authenticates confidential clients', async () => {
    const reg = await register({ token_endpoint_auth_method: 'client_secret_basic' });
    const id = reg.body.client_id!;
    const secret = reg.body.client_secret!;
    const { verifier, challenge } = await pkce();
    const params = authorizeQuery({
      response_type: 'code',
      client_id: id,
      redirect_uri: LOOPBACK,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    const code = async () =>
      new URL(
        (await user.json<{ redirect: string }>('POST', '/api/v1/oauth/approve', { params })).body.redirect,
      ).searchParams.get('code')!;
    const base = { grant_type: 'authorization_code', redirect_uri: LOOPBACK, code_verifier: verifier };
    const none = await token({ ...base, client_id: id, code: await code() });
    expect(none.status).toBe(401);
    expect(none.body.error).toBe('invalid_client');
    const wrong = await token(
      { ...base, code: await code() },
      { authorization: `Basic ${btoa(`${id}:nope`)}` },
    );
    expect(wrong.status).toBe(401);
    const ok = await token(
      { ...base, code: await code() },
      { authorization: `Basic ${btoa(`${id}:${secret}`)}` },
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const post = await token({ ...base, client_id: id, client_secret: secret, code: await code() });
    expect(post.status).toBe(200);
  });

  it('revokes through the revocation endpoint and from the account page', async () => {
    const t = await connect(user, 'read');
    const res = await worker('/oauth/revoke', form({ token: t.refresh, client_id: t.clientId }));
    expect(res.status).toBe(200);
    expect((await mcpList(t.access)).status).toBe(401);

    const t2 = await connect(user, 'write');
    const list = await user.json<{ grants: { id: number; name: string; access: string }[] }>(
      'GET',
      '/api/v1/oauth/grants',
    );
    const g = list.body.grants.find((x) => x.access === 'write')!;
    expect(g.name).toBe('Test Agent');
    const other = (await signUp({ email: 'oauth-other@example.com' })).client;
    expect((await other.json('DELETE', `/api/v1/oauth/grants/${g.id}`)).status).toBe(404);
    expect((await user.json('DELETE', `/api/v1/oauth/grants/${g.id}`)).status).toBe(200);
    expect((await mcpList(t2.access)).status).toBe(401);
    const audit = await env.DB.prepare(
      "SELECT COUNT(*) n FROM audit_log WHERE action = 'oauth.revoke' AND entity_id = ?",
    )
      .bind(String(g.id))
      .first<{ n: number }>();
    expect(audit!.n).toBe(1);
  });

  it('only accepts form bodies at the token endpoint', async () => {
    const res = await worker('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'authorization_code' }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_request');
    expect(
      (await token({ grant_type: 'password', client_id: (await register()).body.client_id })).body.error,
    ).toBe('unsupported_grant_type');
  });
});
