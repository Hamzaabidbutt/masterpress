/**
 * OAuth 2.1 endpoints on the admin host, for AI apps connecting over MCP:
 *
 *   /.well-known/oauth-authorization-server     RFC 8414 metadata
 *   /.well-known/oauth-protected-resource[/mcp]  RFC 9728 metadata for /mcp
 *   GET  /oauth/authorize   → the consent page (/admin/connect), which needs a passkey session
 *   POST /oauth/token       authorization_code (PKCE S256) and refresh_token (rotating)
 *   POST /oauth/register    RFC 7591 dynamic registration (older clients; throttled per IP)
 *   POST /oauth/revoke      RFC 7009
 *
 * Nothing here sets or reads cookies, so the JSON endpoints allow any origin (CORS) for browser-based
 * clients. People only ever sign in with their passkey, on the consent page.
 */
import { Hono } from 'hono';
import type { AppEnv, Ctx } from '../api/context';
import { clientIpHash, dbSession } from '../api/context';
import { hit } from '../auth/throttle';
import { validateAuthorize } from './authorize';
import {
  ClientError,
  getClient,
  isCimdId,
  type OAuthClient,
  pkceMatches,
  registerClient,
  secretMatches,
} from './clients';
import { ALL_SCOPES, issuer, parseScope, resourceUrl, sameResource } from './config';
import { exchangeCode, GrantError, refreshTokens, revokeToken, type TokenSet } from './tokens';

const REGISTER_RULE = { limit: 10, windowSec: 3600 };
const FETCH_RULE = { limit: 30, windowSec: 3600 };
const MAX_FORM = 8 * 1024;

export const oauthRoutes = new Hono<AppEnv>();

function cors(c: Ctx) {
  c.header('access-control-allow-origin', '*');
  c.header('access-control-allow-methods', 'GET, POST, OPTIONS');
  c.header(
    'access-control-allow-headers',
    'authorization, content-type, mcp-protocol-version, mcp-method, mcp-name',
  );
  c.header('access-control-max-age', '86400');
}

const preflight = (c: Ctx) => {
  cors(c);
  return c.body(null, 204);
};

export function authServerMetadata(c: Ctx) {
  const iss = issuer(c.env, c.req.url);
  const methods = ['none', 'client_secret_basic', 'client_secret_post'];
  return {
    issuer: iss,
    authorization_endpoint: `${iss}/oauth/authorize`,
    token_endpoint: `${iss}/oauth/token`,
    registration_endpoint: `${iss}/oauth/register`,
    revocation_endpoint: `${iss}/oauth/revoke`,
    scopes_supported: ALL_SCOPES,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: methods,
    revocation_endpoint_auth_methods_supported: methods,
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}

export function protectedResourceMetadata(c: Ctx) {
  return {
    resource: resourceUrl(c.env, c.req.url),
    authorization_servers: [issuer(c.env, c.req.url)],
    scopes_supported: ALL_SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: 'masterPress',
  };
}

for (const path of [
  '/.well-known/oauth-authorization-server',
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
  '/oauth/token',
  '/oauth/register',
  '/oauth/revoke',
]) {
  oauthRoutes.options(path, preflight);
}

oauthRoutes.get('/.well-known/oauth-authorization-server', (c) => {
  cors(c);
  return c.json(authServerMetadata(c));
});
oauthRoutes.get('/.well-known/oauth-protected-resource', (c) => {
  cors(c);
  return c.json(protectedResourceMetadata(c));
});
oauthRoutes.get('/.well-known/oauth-protected-resource/mcp', (c) => {
  cors(c);
  return c.json(protectedResourceMetadata(c));
});

/** A plain page for errors we must not send back to an app we can't trust. */
function errorPage(c: Ctx, message: string, status: 400 | 429 = 400) {
  const esc = message.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
  c.header(
    'content-security-policy',
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  );
  c.header('x-robots-tag', 'noindex');
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cannot connect this app</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem;color:#1f2937}h1{font-size:1.25rem}</style></head><body><h1>Cannot connect this app</h1><p>${esc}</p><p>Close this window and try connecting again from the app.</p></body></html>`,
    status,
  );
}

oauthRoutes.get('/oauth/authorize', dbSession, async (c) => {
  const url = new URL(c.req.url);
  const clientId = url.searchParams.get('client_id') ?? '';
  if (isCimdId(clientId)) {
    // Each new app address costs an outbound fetch: bounded per visitor.
    const ip = await clientIpHash(c);
    if (ip && (await hit(c.get('cdb'), `oauth-fetch:${ip}`, FETCH_RULE)) > 0)
      return errorPage(c, 'Too many connection attempts. Try again in an hour.', 429);
  }
  const r = await validateAuthorize(c.env, c.get('cdb'), c.req.url, url.searchParams);
  if (!r.ok) return r.fatal ? errorPage(c, r.error) : c.redirect(r.redirect, 302);
  // The consent page re-validates the same parameters through the API before showing anything.
  return c.redirect(`/admin/connect${url.search}`, 302);
});

interface TokenError {
  error: string;
  error_description?: string;
}

function tokenError(c: Ctx, e: TokenError, status: 400 | 401 = 400) {
  cors(c);
  c.header('pragma', 'no-cache');
  if (status === 401) c.header('www-authenticate', 'Basic realm="masterPress"');
  return c.json(e, status);
}

async function readForm(c: Ctx): Promise<URLSearchParams | null> {
  const type = c.req.header('content-type') ?? '';
  if (!type.toLowerCase().startsWith('application/x-www-form-urlencoded')) return null;
  const len = Number(c.req.header('content-length') ?? 0);
  if (len > MAX_FORM) return null;
  const buf = await c.req.arrayBuffer();
  if (buf.byteLength > MAX_FORM) return null;
  return new URLSearchParams(new TextDecoder().decode(buf));
}

/**
 * Client authentication at the token and revocation endpoints. Public clients name themselves; DCR
 * clients with a secret send it by Basic or in the body.
 */
async function authenticateClient(
  c: Ctx,
  form: URLSearchParams,
): Promise<{ client: OAuthClient } | { error: TokenError; status: 400 | 401 }> {
  let id = form.get('client_id');
  let secret = form.get('client_secret');
  const basic = c.req.header('authorization');
  if (basic?.toLowerCase().startsWith('basic ')) {
    try {
      const raw = atob(basic.slice(6).trim());
      const i = raw.indexOf(':');
      if (i < 0) throw new Error('no colon');
      const bid = decodeURIComponent(raw.slice(0, i));
      if (id && id !== bid) throw new Error('mismatch');
      id = bid;
      secret = decodeURIComponent(raw.slice(i + 1));
    } catch {
      return {
        error: { error: 'invalid_client', error_description: 'Malformed Basic credentials' },
        status: 401,
      };
    }
  }
  if (!id)
    return { error: { error: 'invalid_request', error_description: 'client_id is required' }, status: 400 };
  const client = await getClient(c.get('cdb'), id, { allowFetch: false });
  if (!client)
    return { error: { error: 'invalid_client', error_description: 'Unknown client' }, status: 401 };
  if (client.authMethod !== 'none' && !(await secretMatches(client, secret)))
    return {
      error: { error: 'invalid_client', error_description: 'Client authentication failed' },
      status: 401,
    };
  return { client };
}

oauthRoutes.post('/oauth/token', dbSession, async (c) => {
  c.header('pragma', 'no-cache');
  const form = await readForm(c);
  if (!form)
    return tokenError(c, {
      error: 'invalid_request',
      error_description: 'Send a form-encoded body under 8 KB',
    });
  const auth = await authenticateClient(c, form);
  if ('error' in auth) return tokenError(c, auth.error, auth.status);
  const db = c.get('cdb');
  const canonical = resourceUrl(c.env, c.req.url);
  const resource = form.get('resource');
  if (resource && !sameResource(resource, canonical))
    return tokenError(c, {
      error: 'invalid_target',
      error_description: `Tokens are only issued for ${canonical}`,
    });
  try {
    const grantType = form.get('grant_type');
    let tokens: TokenSet;
    if (grantType === 'authorization_code') {
      const verifier = form.get('code_verifier') ?? '';
      tokens = await exchangeCode(db, form.get('code') ?? '', {
        clientId: auth.client.id,
        redirectUri: form.get('redirect_uri'),
        resource,
        checkPkce: (challenge) => pkceMatches(verifier, challenge),
        sameResource,
      });
    } else if (grantType === 'refresh_token') {
      const scope = form.has('scope') ? parseScope(form.get('scope')) : null;
      if (form.has('scope') && !scope) return tokenError(c, { error: 'invalid_scope' });
      tokens = await refreshTokens(db, form.get('refresh_token') ?? '', {
        clientId: auth.client.id,
        scope,
        resource,
        sameResource,
      });
    } else {
      return tokenError(c, { error: 'unsupported_grant_type' });
    }
    cors(c);
    return c.json(tokens);
  } catch (e) {
    if (e instanceof GrantError) return tokenError(c, { error: e.code, error_description: e.message });
    throw e;
  }
});

oauthRoutes.post('/oauth/register', dbSession, async (c) => {
  cors(c);
  const ip = await clientIpHash(c);
  const wait = ip ? await hit(c.get('cdb'), `oauth-reg:${ip}`, REGISTER_RULE) : 0;
  if (wait > 0) {
    c.header('retry-after', String(wait));
    return c.json({ error: 'slow_down', error_description: 'Too many registrations' }, 429);
  }
  const len = Number(c.req.header('content-length') ?? 0);
  const buf = len > 16 * 1024 ? null : await c.req.arrayBuffer();
  if (!buf || buf.byteLength > 16 * 1024)
    return c.json({ error: 'invalid_client_metadata', error_description: 'Body too large' }, 400);
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(buf));
  } catch {
    return c.json({ error: 'invalid_client_metadata', error_description: 'Invalid JSON' }, 400);
  }
  try {
    return c.json(await registerClient(c.get('cdb'), body), 201);
  } catch (e) {
    if (e instanceof ClientError) return c.json({ error: e.code, error_description: e.message }, 400);
    throw e;
  }
});

oauthRoutes.post('/oauth/revoke', dbSession, async (c) => {
  const form = await readForm(c);
  if (!form) return tokenError(c, { error: 'invalid_request' });
  const auth = await authenticateClient(c, form);
  if ('error' in auth) return tokenError(c, auth.error, auth.status);
  await revokeToken(c.get('cdb'), form.get('token') ?? '', auth.client.id);
  cors(c);
  return c.body(null, 200);
});
