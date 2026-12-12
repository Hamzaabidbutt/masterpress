/**
 * Validation of an authorization request, shared by GET /oauth/authorize (which hands the browser to the
 * consent page) and the consent API (which checks it again before showing or approving anything).
 *
 * Order matters (RFC 6749 §4.1.2.1): until the client and redirect_uri are known good, errors are shown to
 * the user and never redirected. After that they go back to the app as error=… on its redirect_uri.
 */
import type { Env } from '../env';
import { ClientError, getClient, type OAuthClient, redirectMatches } from './clients';
import { ALL_SCOPES, issuer, parseScope, resourceUrl, type Scope, sameResource } from './config';

type Db = D1Database | D1DatabaseSession;

export interface AuthorizeRequest {
  client: OAuthClient;
  redirectUri: string;
  state: string | null;
  scopes: Scope[];
  resource: string;
  codeChallenge: string;
}

export type AuthorizeResult =
  | { ok: true; req: AuthorizeRequest }
  /** Shown to the user: we can't trust where to send them. */
  | { ok: false; fatal: true; error: string }
  /** Sent back to the app. */
  | { ok: false; fatal: false; redirect: string };

export const AUTHORIZE_PARAMS = [
  'response_type',
  'client_id',
  'redirect_uri',
  'state',
  'scope',
  'resource',
  'code_challenge',
  'code_challenge_method',
] as const;

/** Appends OAuth response parameters (plus `iss`, RFC 9207) to a redirect URI. */
export function withParams(uri: string, params: Record<string, string | null | undefined>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v);
  return u.toString();
}

export async function validateAuthorize(
  env: Env,
  db: Db,
  reqUrl: string,
  p: URLSearchParams,
  fetcher?: typeof fetch,
): Promise<AuthorizeResult> {
  for (const k of AUTHORIZE_PARAMS)
    if (p.getAll(k).length > 1) return { ok: false, fatal: true, error: `The ${k} parameter appears twice.` };
  const clientId = p.get('client_id') ?? '';
  if (!clientId)
    return { ok: false, fatal: true, error: 'The app did not say who it is (client_id is missing).' };
  let client: OAuthClient | null;
  try {
    client = await getClient(db, clientId, { allowFetch: true, fetcher });
  } catch (e) {
    if (e instanceof ClientError) return { ok: false, fatal: true, error: e.message };
    throw e;
  }
  if (!client) return { ok: false, fatal: true, error: 'This app is not registered here.' };
  const redirectUri = p.get('redirect_uri') ?? '';
  if (!redirectUri || !redirectMatches(client.redirectUris, redirectUri))
    return { ok: false, fatal: true, error: 'The app asked to send you to an address it did not register.' };

  const iss = issuer(env, reqUrl);
  const state = p.get('state');
  const fail = (error: string, description: string): AuthorizeResult => ({
    ok: false,
    fatal: false,
    redirect: withParams(redirectUri, { error, error_description: description, state, iss }),
  });
  if (p.get('response_type') !== 'code')
    return fail('unsupported_response_type', 'Only response_type=code is supported');
  const challenge = p.get('code_challenge') ?? '';
  if (p.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge))
    return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required');
  const scopes = parseScope(p.get('scope'));
  if (!scopes) return fail('invalid_scope', `Supported scopes: ${ALL_SCOPES.join(' ')}`);
  const canonical = resourceUrl(env, reqUrl);
  const resource = p.get('resource');
  if (resource && !sameResource(resource, canonical))
    return fail('invalid_target', `This server only issues tokens for ${canonical}`);
  if (state && state.length > 500) return fail('invalid_request', 'state is too long');
  return {
    ok: true,
    req: {
      client,
      redirectUri,
      state,
      // No scope asked for: offer everything, and let the user pick on the consent page.
      scopes: scopes.length ? scopes : [...ALL_SCOPES],
      resource: canonical,
      codeChallenge: challenge,
    },
  };
}
