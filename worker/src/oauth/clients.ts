/**
 * OAuth clients: who may ask for access, and where the answer may be sent.
 *
 *  - Client ID Metadata Documents (preferred by MCP): the client_id is an https URL serving the app's
 *    metadata. Fetched once a day at most, with the same address guards as the link checker.
 *  - Dynamic Client Registration (RFC 7591, deprecated by MCP but still what many apps use).
 *
 * A client's name is whatever it says it is; the consent page shows the address the user will be sent
 * back to, which is what actually matters.
 */
import { b64url, randomToken, sha256Hex } from '../auth/crypto';
import { blockedHost } from '../core/links';
import { clock } from '../lib/time';
import { SECRET_PREFIX } from './config';

export type AuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';

export interface OAuthClient {
  id: string;
  kind: 'cimd' | 'dcr';
  name: string;
  uri: string | null;
  redirectUris: string[];
  authMethod: AuthMethod;
  secretHash: string | null;
}

export const OAUTH_CLIENT_SQL = {
  get: 'SELECT id, kind, name, uri, redirect_uris AS redirectUris, auth_method AS authMethod, secret_hash AS secretHash, fetched_at AS fetchedAt FROM oauth_clients WHERE id = ?',
  upsertCimd: `INSERT INTO oauth_clients (id, kind, name, uri, redirect_uris, auth_method, created_at, fetched_at)
     VALUES (?1, 'cimd', ?2, ?3, ?4, 'none', ?5, ?5)
     ON CONFLICT (id) DO UPDATE SET name = excluded.name, uri = excluded.uri,
       redirect_uris = excluded.redirect_uris, fetched_at = excluded.fetched_at`,
  insertDcr: `INSERT INTO oauth_clients (id, kind, name, uri, redirect_uris, auth_method, secret_hash, created_at)
     VALUES (?, 'dcr', ?, ?, ?, ?, ?, ?)`,
  /** Nightly: registrations nobody ever approved. */
  pruneUnused: `DELETE FROM oauth_clients WHERE created_at < ? AND id IN (
     SELECT c.id FROM oauth_clients c WHERE c.created_at < ? AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = c.id) LIMIT 500)`,
} as const;

const MAX_REDIRECTS = 10;
const CIMD_MAX_BYTES = 10 * 1024;
const CIMD_FRESH_SEC = 86400;
const CIMD_STALE_OK_SEC = 7 * 86400;
const DENIED_SCHEMES = new Set([
  'javascript:',
  'data:',
  'vbscript:',
  'file:',
  'blob:',
  'about:',
  'filesystem:',
]);
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export class ClientError extends Error {
  constructor(
    readonly code: 'invalid_client' | 'invalid_client_metadata' | 'invalid_redirect_uri',
    message: string,
  ) {
    super(message);
  }
}

/**
 * Redirect URIs we accept: https anywhere, http only on loopback (native apps, RFC 8252 §7.3), and
 * private-use schemes of installed apps (§7.1). Never fragments, credentials or script-like schemes.
 */
export function validRedirectUri(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 2000 || /[\s<>"]/.test(raw)) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password || DENIED_SCHEMES.has(u.protocol)) return false;
  if (u.protocol === 'https:') return !!u.hostname;
  if (u.protocol === 'http:') return LOOPBACK.has(u.hostname);
  return /^[a-z][a-z0-9+.-]{1,60}:$/.test(u.protocol);
}

/** Exact match, except that loopback redirects may use any port (RFC 8252 §7.3). */
export function redirectMatches(registered: string[], given: string): boolean {
  if (registered.includes(given)) return true;
  let g: URL;
  try {
    g = new URL(given);
  } catch {
    return false;
  }
  if (g.protocol !== 'http:' || !LOOPBACK.has(g.hostname)) return false;
  return registered.some((r) => {
    try {
      const u = new URL(r);
      return (
        u.protocol === 'http:' &&
        u.hostname === g.hostname &&
        u.pathname === g.pathname &&
        u.search === g.search
      );
    } catch {
      return false;
    }
  });
}

export function isCimdId(clientId: string): boolean {
  return clientId.startsWith('https://');
}

function validCimdUrl(raw: string): boolean {
  if (raw.length > 500) return false;
  try {
    const u = new URL(raw);
    return (
      u.protocol === 'https:' &&
      u.pathname.length > 1 &&
      !u.hash &&
      !u.username &&
      !u.password &&
      !blockedHost(raw)
    );
  } catch {
    return false;
  }
}

const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const httpsUri = (v: unknown) => {
  const s = str(v, 500);
  if (!s) return null;
  try {
    return new URL(s).protocol === 'https:' ? s : null;
  } catch {
    return null;
  }
};

function rowToClient(r: Record<string, unknown>): OAuthClient {
  return {
    id: String(r.id),
    kind: r.kind as 'cimd' | 'dcr',
    name: String(r.name),
    uri: (r.uri as string | null) ?? null,
    redirectUris: JSON.parse(String(r.redirectUris)) as string[],
    authMethod: r.authMethod as AuthMethod,
    secretHash: (r.secretHash as string | null) ?? null,
  };
}

/** Fetches and validates a Client ID Metadata Document. One subrequest, at most 10 KB, no redirects. */
export async function fetchCimd(clientId: string, fetcher: typeof fetch = fetch) {
  if (!validCimdUrl(clientId))
    throw new ClientError('invalid_client', 'This app’s client ID is not a valid address');
  let res: Response;
  try {
    res = await fetcher(clientId, {
      redirect: 'manual',
      headers: { accept: 'application/json', 'user-agent': 'masterPress-OAuth/1.0' },
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new ClientError('invalid_client', 'Could not load this app’s details');
  }
  if (res.status !== 200)
    throw new ClientError('invalid_client', `This app’s details answered ${res.status}`);
  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > CIMD_MAX_BYTES) {
      await reader.cancel();
      throw new ClientError('invalid_client', 'This app’s details are too large');
    }
    chunks.push(value);
  }
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(new TextDecoder().decode(concat(chunks))) as Record<string, unknown>;
  } catch {
    throw new ClientError('invalid_client', 'This app’s details are not valid JSON');
  }
  if (!doc || typeof doc !== 'object' || doc.client_id !== clientId)
    throw new ClientError('invalid_client', 'This app’s details do not match its client ID');
  const name = str(doc.client_name, 120);
  const uris = Array.isArray(doc.redirect_uris) ? doc.redirect_uris : [];
  if (!name || !uris.length || uris.length > MAX_REDIRECTS || !uris.every(validRedirectUri))
    throw new ClientError('invalid_client', 'This app’s details lack a name or valid redirect addresses');
  const method = doc.token_endpoint_auth_method ?? 'none';
  if (method !== 'none')
    throw new ClientError(
      'invalid_client',
      `This app signs in with ${String(method)}, which masterPress does not support`,
    );
  return { name, uri: httpsUri(doc.client_uri), redirectUris: uris as string[] };
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

/**
 * Looks a client up, fetching (or refreshing) a metadata document when the client_id is a URL.
 * `allowFetch` is false on the token endpoint: by then the client was resolved at authorization.
 */
export async function getClient(
  db: D1Database | D1DatabaseSession,
  clientId: string,
  opts: { allowFetch: boolean; fetcher?: typeof fetch },
): Promise<OAuthClient | null> {
  if (!clientId || clientId.length > 500) return null;
  const row = await db.prepare(OAUTH_CLIENT_SQL.get).bind(clientId).first<Record<string, unknown>>();
  const now = clock.now();
  if (!isCimdId(clientId)) return row && row.kind === 'dcr' ? rowToClient(row) : null;
  const age = row ? now - Number(row.fetchedAt ?? 0) : Number.POSITIVE_INFINITY;
  if (row && (age < CIMD_FRESH_SEC || !opts.allowFetch)) return rowToClient(row);
  if (!opts.allowFetch) return null;
  try {
    const doc = await fetchCimd(clientId, opts.fetcher);
    await db
      .prepare(OAUTH_CLIENT_SQL.upsertCimd)
      .bind(clientId, doc.name, doc.uri, JSON.stringify(doc.redirectUris), now)
      .run();
    return {
      id: clientId,
      kind: 'cimd',
      name: doc.name,
      uri: doc.uri,
      redirectUris: doc.redirectUris,
      authMethod: 'none',
      secretHash: null,
    };
  } catch (e) {
    // The app's site being briefly down shouldn't disconnect people: a recent copy still works.
    if (row && age < CIMD_STALE_OK_SEC) return rowToClient(row);
    throw e;
  }
}

/** RFC 7591 registration. Returns the response body (201). */
export async function registerClient(db: D1Database | D1DatabaseSession, body: unknown) {
  if (!body || typeof body !== 'object')
    throw new ClientError('invalid_client_metadata', 'Expected a JSON object');
  const b = body as Record<string, unknown>;
  const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
  if (!uris.length || uris.length > MAX_REDIRECTS || !uris.every(validRedirectUri))
    throw new ClientError(
      'invalid_redirect_uri',
      'redirect_uris must list 1–10 https, loopback http or app-scheme addresses',
    );
  const grants = Array.isArray(b.grant_types) ? b.grant_types : ['authorization_code', 'refresh_token'];
  if (!grants.every((g) => g === 'authorization_code' || g === 'refresh_token'))
    throw new ClientError(
      'invalid_client_metadata',
      'Only authorization_code and refresh_token grants are supported',
    );
  const responses = Array.isArray(b.response_types) ? b.response_types : ['code'];
  if (!responses.every((r) => r === 'code'))
    throw new ClientError('invalid_client_metadata', 'Only the code response type is supported');
  // RFC 7591 §2: omitted means client_secret_basic.
  const method = (b.token_endpoint_auth_method ?? 'client_secret_basic') as string;
  if (method !== 'none' && method !== 'client_secret_basic' && method !== 'client_secret_post')
    throw new ClientError('invalid_client_metadata', `token_endpoint_auth_method ${method} is not supported`);
  const name = str(b.client_name, 120) ?? 'Unnamed app';
  const uri = httpsUri(b.client_uri);
  const id = `mpc_${randomToken(18)}`;
  const secret = method === 'none' ? null : `${SECRET_PREFIX}${randomToken(32)}`;
  const now = clock.now();
  await db
    .prepare(OAUTH_CLIENT_SQL.insertDcr)
    .bind(id, name, uri, JSON.stringify(uris), method, secret ? await sha256Hex(secret) : null, now)
    .run();
  return {
    client_id: id,
    client_id_issued_at: now,
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    client_name: name,
    ...(uri ? { client_uri: uri } : {}),
    redirect_uris: uris as string[],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: method,
  };
}

/** Constant-time check of a client secret against its stored hash. */
export async function secretMatches(client: OAuthClient, secret: string | null): Promise<boolean> {
  if (!client.secretHash || !secret) return false;
  const a = new TextEncoder().encode(await sha256Hex(secret));
  const b = new TextEncoder().encode(client.secretHash);
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** PKCE S256: BASE64URL(SHA-256(verifier)) === challenge. */
export async function pkceMatches(verifier: string, challenge: string): Promise<boolean> {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  return b64url(digest) === challenge;
}
