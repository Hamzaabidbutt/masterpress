/**
 * MCP end to end, run by editor.e2e.ts against the same `wrangler dev`, signed out:
 *   an "AI app" registers (DCR) → /oauth/authorize → the consent page asks for the passkey → read and
 *   write → Allow → the app's loopback redirect gets a code (+ state, iss) → token (PKCE) → MCP calls in
 *   both protocol eras: list_sites, create_post (Markdown), get_post → the draft shows in the admin →
 *   Account › Connected AI apps → Disconnect → the token stops working.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Page } from 'playwright';

export interface McpEnv {
  admin: Page;
  origin: string;
  step: (s: string) => void;
  email: string;
  password: string;
}

const REDIRECT = 'http://127.0.0.1:47811/callback';
const b64url = (b: Buffer) => b.toString('base64url');

function expect(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

export async function mcpChecks(env: McpEnv) {
  const { admin, origin, step, email, password } = env;
  const creds = { email, password };
  const resource = `${origin}/mcp`;

  step('mcp: discovery metadata and a 401 that points at it');
  const unauth = await fetch(`${origin}/mcp`, { method: 'POST', body: '{}' });
  expect(unauth.status === 401, `mcp without token: ${unauth.status}`);
  const challenge = unauth.headers.get('www-authenticate') ?? '';
  const prm = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
  expect(prm, `no resource_metadata in ${challenge}`);
  const meta = (await (await fetch(prm)).json()) as { resource: string; authorization_servers: string[] };
  expect(meta.resource === resource, `resource ${meta.resource}`);
  const as = (await (
    await fetch(`${meta.authorization_servers[0]}/.well-known/oauth-authorization-server`)
  ).json()) as Record<string, string>;

  step('mcp: registering an app and opening the consent page signed out');
  const reg = (await (
    await fetch(as.registration_endpoint!, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'E2E Agent',
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: 'none',
      }),
    })
  ).json()) as { client_id: string };
  const verifier = b64url(randomBytes(32));
  const codeChallenge = b64url(createHash('sha256').update(verifier).digest());
  const auth = new URL(as.authorization_endpoint!);
  for (const [k, v] of Object.entries({
    response_type: 'code',
    client_id: reg.client_id,
    redirect_uri: REDIRECT,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    state: 'e2e-state',
    scope: 'content:read content:write site:manage',
    resource,
  }))
    auth.searchParams.set(k, v);

  let landed = '';
  await admin.route('http://127.0.0.1:47811/**', (route) => {
    landed = route.request().url();
    return route.fulfill({ status: 200, contentType: 'text/plain', body: 'You can close this window.' });
  });
  await admin.goto(auth.toString());
  await admin.getByRole('heading', { name: 'Connect an AI app' }).waitFor();
  await admin.fill('#email', creds.email);
  await admin.fill('#password', creds.password);
  await admin.getByRole('button', { name: 'Sign in', exact: true }).click();
  await admin.getByRole('heading', { name: /Allow E2E Agent to use masterPress/ }).waitFor();
  await admin.getByText('Unverified: the name is what the app says it is').waitFor();
  await admin.getByText('127.0.0.1:47811').waitFor();
  await admin.getByRole('radio', { name: /Whole website/ }).check();
  await admin.getByRole('button', { name: 'Allow' }).click();
  await admin.waitForURL(/127\.0\.0\.1:47811/);
  const back = new URL(landed);
  expect(back.searchParams.get('state') === 'e2e-state', `state ${landed}`);
  expect(back.searchParams.get('iss') === as.issuer, `iss ${landed}`);
  const code = back.searchParams.get('code');
  expect(code, `no code in ${landed}`);

  step('mcp: exchanging the code (PKCE) for tokens');
  const tokenRes = await fetch(as.token_endpoint!, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
      client_id: reg.client_id,
      resource,
    }),
  });
  const tokens = (await tokenRes.json()) as { access_token: string; scope: string };
  expect(tokenRes.status === 200, `token: ${JSON.stringify(tokens)}`);
  expect(tokens.scope === 'content:read content:write site:manage', `scope ${tokens.scope}`);

  const rpc = async (
    method: string,
    params: Record<string, unknown> = {},
    era: 'modern' | 'legacy' = 'modern',
  ) => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${tokens.access_token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (era === 'modern') {
      headers['mcp-protocol-version'] = '2026-07-28';
      headers['mcp-method'] = method;
      if (typeof params.name === 'string') headers['mcp-name'] = params.name;
      params = {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      };
    } else headers['mcp-protocol-version'] = '2025-06-18';
    const res = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    // biome-ignore lint/suspicious/noExplicitAny: JSON-RPC bodies are checked by hand below
    return { status: res.status, body: (await res.json()) as { result?: any; error?: any } };
  };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = await rpc('tools/call', { name, arguments: args });
    expect(r.status === 200 && !r.body.result?.isError, `${name}: ${JSON.stringify(r.body)}`);
    // biome-ignore lint/suspicious/noExplicitAny: tool outputs are checked by hand below
    return r.body.result.structuredContent as Record<string, any>;
  };

  step('mcp: legacy initialize, then modern tools over the same token');
  const init = await rpc(
    'initialize',
    { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } },
    'legacy',
  );
  expect(init.body.result?.protocolVersion === '2025-06-18', `initialize: ${JSON.stringify(init.body)}`);
  const sites = await tool('list_sites', {});
  const blog = (sites.sites as { id: number; name: string }[]).find((s) => s.name === 'E2E Blog');
  expect(blog, `sites: ${JSON.stringify(sites)}`);
  const created = await tool('create_post', {
    site: blog.id,
    title: 'Drafted over MCP',
    content: '## From an agent\n\nThis draft was written with **Markdown** over MCP.',
  });
  expect(created.status === 'draft', `create: ${JSON.stringify(created)}`);
  const read = await tool('get_post', { site: blog.id, id: created.id });
  expect(String(read.content).includes('## From an agent'), `get_post: ${read.content}`);

  step('mcp: the draft is in the admin, with its heading');
  await admin.unroute('http://127.0.0.1:47811/**');
  await admin.goto(`/admin/edit/${created.id}`);
  await admin.getByRole('heading', { name: 'From an agent' }).waitFor();

  step('mcp: changing the site itself (stylesheet, page cache)');
  await tool('set_custom_css', { site: blog.id, css: '.from-an-agent { color: teal; }' });
  await tool('clear_cache', { site: blog.id });

  step('mcp: disconnecting the app from the account page');
  await admin.goto('/admin/account');
  const row = admin.getByRole('listitem').filter({ hasText: 'E2E Agent' });
  await row.getByText(/whole website/i).waitFor();
  admin.once('dialog', (d) => d.accept());
  await row.getByRole('button', { name: 'Disconnect' }).click();
  await admin.getByText('No apps connected.').waitFor();
  const after = await rpc('tools/list');
  expect(after.status === 401, `after disconnect: ${after.status}`);
}
