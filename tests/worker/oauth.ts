/** Test helpers for the OAuth flow AI apps use: register, authorize, consent, token. */
import { exports } from 'cloudflare:workers';
import { expect } from 'vitest';
import { b64url } from './authenticator';
import type { signUp } from './users';

export type Client = Awaited<ReturnType<typeof signUp>>['client'];
export const BASE = 'https://admin.test';
export const RESOURCE = `${BASE}/mcp`;
export const LOOPBACK = 'http://127.0.0.1:33418/callback';

export const worker = (path: string, init?: RequestInit) => exports.default.fetch(`${BASE}${path}`, init);

export async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
  );
  return { verifier, challenge };
}

export async function register(body: Record<string, unknown> = {}, ip = crypto.randomUUID()) {
  const res = await worker('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
    body: JSON.stringify({
      client_name: 'Test Agent',
      redirect_uris: [LOOPBACK],
      token_endpoint_auth_method: 'none',
      ...body,
    }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}

export function authorizeQuery(p: Record<string, string | undefined>) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(p)) if (v !== undefined) q.set(k, v);
  return q.toString();
}

export function form(
  p: Record<string, string | undefined>,
  headers: Record<string, string> = {},
): RequestInit {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(p)) if (v !== undefined) q.set(k, v);
  return {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: q.toString(),
  };
}

export async function token(p: Record<string, string | undefined>, headers?: Record<string, string>) {
  const res = await worker('/oauth/token', form(p, headers));
  return { status: res.status, body: (await res.json()) as Record<string, string>, res };
}

/** The whole flow for a signed-in user: register a client, approve, exchange the code. */
export async function connect(user: Client, access: 'read' | 'write' | 'manage', clientId?: string) {
  const id = clientId ?? (await register()).body.client_id!;
  const { verifier, challenge } = await pkce();
  const params = authorizeQuery({
    response_type: 'code',
    client_id: id,
    redirect_uri: LOOPBACK,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'xyz',
    resource: RESOURCE,
  });
  const ok = await user.json<{ redirect: string }>('POST', '/api/v1/oauth/approve', { params, access });
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  const code = new URL(ok.body.redirect).searchParams.get('code')!;
  const t = await token({
    grant_type: 'authorization_code',
    code,
    redirect_uri: LOOPBACK,
    code_verifier: verifier,
    client_id: id,
    resource: RESOURCE,
  });
  expect(t.status, JSON.stringify(t.body)).toBe(200);
  return { clientId: id, access: t.body.access_token!, refresh: t.body.refresh_token!, scope: t.body.scope! };
}
