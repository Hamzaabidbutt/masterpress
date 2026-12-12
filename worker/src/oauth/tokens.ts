/**
 * Grants, authorization codes and tokens. A grant is one approval on the consent page; codes and
 * tokens hang off it, so revoking a grant ends every token it produced. D1 keeps SHA-256 hashes only.
 *
 * Refresh tokens rotate on every use. A refresh token presented again after its grace window means two
 * parties hold it, so the whole grant is revoked (OAuth 2.1 §4.3.1). An authorization code used twice
 * does the same (RFC 6749 §4.1.2).
 */
import { randomToken, sha256Hex } from '../auth/crypto';
import { clock } from '../lib/time';
import {
  ACCESS_PREFIX,
  ACCESS_TTL,
  CODE_PREFIX,
  CODE_TTL,
  REFRESH_PREFIX,
  REFRESH_REUSE_GRACE,
  REFRESH_TTL,
  type Scope,
} from './config';

type Db = D1Database | D1DatabaseSession;

/** last_used_at on a grant is written at most this often (D1 write budget). */
const TOUCH_EVERY = 3600;

export const OAUTH_SQL = {
  activeGrantFor:
    'SELECT id FROM oauth_grants WHERE user_id = ? AND client_id = ? AND resource = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1',
  insertGrant:
    'INSERT INTO oauth_grants (user_id, client_id, scope, resource, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id',
  updateGrantScope: 'UPDATE oauth_grants SET scope = ? WHERE id = ?',
  insertCode:
    'INSERT INTO oauth_codes (code_hash, grant_id, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?)',
  /** Burns the code whatever happens next. No row: unknown, or burnt already (codeState says which). */
  takeCode: `UPDATE oauth_codes SET used_at = ?2 WHERE code_hash = ?1 AND used_at IS NULL
     RETURNING grant_id AS grantId, redirect_uri AS redirectUri, code_challenge AS challenge, expires_at AS expiresAt`,
  codeState: 'SELECT grant_id AS grantId FROM oauth_codes WHERE code_hash = ?',
  grant: `SELECT g.id, g.user_id AS userId, g.client_id AS clientId, g.scope, g.resource, g.revoked_at AS revokedAt
     FROM oauth_grants g WHERE g.id = ?`,
  insertToken: 'INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires_at) VALUES (?, ?, ?, ?)',
  /** First use of a refresh token. No row: unknown, or used already (refreshState says when). */
  takeRefresh: `UPDATE oauth_tokens SET used_at = ?2 WHERE token_hash = ?1 AND kind = 'refresh' AND used_at IS NULL
     RETURNING grant_id AS grantId, expires_at AS expiresAt`,
  refreshState:
    "SELECT grant_id AS grantId, expires_at AS expiresAt, used_at AS usedAt FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'",
  access: `SELECT t.grant_id AS grantId, t.expires_at AS expiresAt, g.user_id AS userId, g.scope, g.resource,
       g.last_used_at AS lastUsedAt, g.client_id AS clientId, c.name AS clientName,
       u.email, u.display_name AS displayName, u.is_superadmin AS isSuperadmin
     FROM oauth_tokens t
     JOIN oauth_grants g ON g.id = t.grant_id AND g.revoked_at IS NULL
     JOIN oauth_clients c ON c.id = g.client_id
     JOIN users u ON u.id = g.user_id AND u.status = 'active'
     WHERE t.token_hash = ? AND t.kind = 'access'`,
  touchGrant: 'UPDATE oauth_grants SET last_used_at = ? WHERE id = ?',
  tokenGrant: 'SELECT grant_id AS grantId FROM oauth_tokens WHERE token_hash = ?',
  revokeGrant: 'UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
  deleteGrantTokens: 'DELETE FROM oauth_tokens WHERE grant_id = ?',
  deleteGrantCodes: 'DELETE FROM oauth_codes WHERE grant_id = ?',
  listGrants: `SELECT g.id, g.scope, g.created_at AS createdAt, g.last_used_at AS lastUsedAt,
       c.id AS clientId, c.name AS clientName, c.uri AS clientUri, c.kind AS clientKind
     FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id
     WHERE g.user_id = ? AND g.revoked_at IS NULL ORDER BY g.created_at DESC LIMIT 100`,
  grantOwner:
    'SELECT g.id, g.client_id AS clientId, c.name AS clientName FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id WHERE g.id = ? AND g.user_id = ? AND g.revoked_at IS NULL',
  /** Nightly. */
  pruneCodes: 'DELETE FROM oauth_codes WHERE expires_at < ?',
  pruneTokens: 'DELETE FROM oauth_tokens WHERE expires_at < ?',
  pruneRevoked: 'DELETE FROM oauth_grants WHERE revoked_at IS NOT NULL AND revoked_at < ?',
} as const;

export interface TokenSet {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export interface Principal {
  grantId: number;
  userId: number;
  email: string;
  displayName: string;
  isSuperadmin: boolean;
  scopes: Scope[];
  resource: string;
  clientId: string;
  clientName: string;
}

export class GrantError extends Error {
  constructor(
    readonly code: 'invalid_grant' | 'invalid_scope' | 'invalid_target',
    message: string,
  ) {
    super(message);
  }
}

/** One grant per user, app and resource: approving the same app again updates its scope. */
export async function upsertGrant(
  db: Db,
  g: { userId: number; clientId: string; scopes: Scope[]; resource: string },
): Promise<number> {
  const scope = g.scopes.join(' ');
  const existing = await db
    .prepare(OAUTH_SQL.activeGrantFor)
    .bind(g.userId, g.clientId, g.resource)
    .first<{ id: number }>();
  if (existing) {
    await db.prepare(OAUTH_SQL.updateGrantScope).bind(scope, existing.id).run();
    return existing.id;
  }
  const row = await db
    .prepare(OAUTH_SQL.insertGrant)
    .bind(g.userId, g.clientId, scope, g.resource, clock.now())
    .first<{ id: number }>();
  if (!row) throw new Error('grant insert returned nothing');
  return row.id;
}

export async function issueCode(
  db: Db,
  grantId: number,
  redirectUri: string,
  codeChallenge: string,
): Promise<string> {
  const code = `${CODE_PREFIX}${randomToken(32)}`;
  await db
    .prepare(OAUTH_SQL.insertCode)
    .bind(await sha256Hex(code), grantId, redirectUri, codeChallenge, clock.now() + CODE_TTL)
    .run();
  return code;
}

async function issueTokens(db: Db, grantId: number, scope: string): Promise<TokenSet> {
  const access = `${ACCESS_PREFIX}${randomToken(32)}`;
  const refresh = `${REFRESH_PREFIX}${randomToken(32)}`;
  const now = clock.now();
  await db.batch([
    db.prepare(OAUTH_SQL.insertToken).bind(await sha256Hex(access), grantId, 'access', now + ACCESS_TTL),
    db.prepare(OAUTH_SQL.insertToken).bind(await sha256Hex(refresh), grantId, 'refresh', now + REFRESH_TTL),
    db.prepare(OAUTH_SQL.touchGrant).bind(now, grantId),
  ]);
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: ACCESS_TTL,
    refresh_token: refresh,
    scope,
  };
}

interface GrantRow {
  id: number;
  userId: number;
  clientId: string;
  scope: string;
  resource: string;
  revokedAt: number | null;
}

export async function revokeGrant(db: Db, grantId: number): Promise<void> {
  await db.batch([
    db.prepare(OAUTH_SQL.revokeGrant).bind(clock.now(), grantId),
    db.prepare(OAUTH_SQL.deleteGrantTokens).bind(grantId),
    db.prepare(OAUTH_SQL.deleteGrantCodes).bind(grantId),
  ]);
}

/**
 * authorization_code grant. `checkPkce(challenge)` verifies the code_verifier; `resource`, when the client
 * sends one, must name the resource the user approved.
 */
export async function exchangeCode(
  db: Db,
  code: string,
  req: {
    clientId: string;
    redirectUri: string | null;
    resource: string | null;
    checkPkce: (challenge: string) => Promise<boolean>;
    sameResource: (given: string, granted: string) => boolean;
  },
): Promise<TokenSet> {
  if (!code.startsWith(CODE_PREFIX) || code.length > 100)
    throw new GrantError('invalid_grant', 'Unknown code');
  const now = clock.now();
  const hash = await sha256Hex(code);
  const row = await db
    .prepare(OAUTH_SQL.takeCode)
    .bind(hash, now)
    .first<{ grantId: number; redirectUri: string; challenge: string; expiresAt: number }>();
  if (!row) {
    const used = await db.prepare(OAUTH_SQL.codeState).bind(hash).first<{ grantId: number }>();
    if (!used) throw new GrantError('invalid_grant', 'Unknown code');
    // Used before: someone replayed it. Whatever the first exchange produced is now suspect.
    const g = await db.prepare(OAUTH_SQL.grant).bind(used.grantId).first<GrantRow>();
    if (g && g.clientId === req.clientId) await revokeGrant(db, g.id);
    throw new GrantError('invalid_grant', 'Code already used');
  }
  const grant = await db.prepare(OAUTH_SQL.grant).bind(row.grantId).first<GrantRow>();
  if (!grant || grant.revokedAt) throw new GrantError('invalid_grant', 'This approval was revoked');
  if (grant.clientId !== req.clientId)
    throw new GrantError('invalid_grant', 'Code was issued to another client');
  if (row.expiresAt <= now) throw new GrantError('invalid_grant', 'Code expired');
  if (req.redirectUri !== row.redirectUri)
    throw new GrantError('invalid_grant', 'redirect_uri does not match');
  if (!(await req.checkPkce(row.challenge)))
    throw new GrantError('invalid_grant', 'PKCE verification failed');
  if (req.resource && !req.sameResource(req.resource, grant.resource))
    throw new GrantError('invalid_target', 'resource does not match the approved one');
  return issueTokens(db, grant.id, grant.scope);
}

/** refresh_token grant, with rotation and reuse detection. */
export async function refreshTokens(
  db: Db,
  token: string,
  req: {
    clientId: string;
    scope: Scope[] | null;
    resource: string | null;
    sameResource: (given: string, granted: string) => boolean;
  },
): Promise<TokenSet> {
  if (!token.startsWith(REFRESH_PREFIX) || token.length > 100)
    throw new GrantError('invalid_grant', 'Unknown refresh token');
  const now = clock.now();
  const hash = await sha256Hex(token);
  let row = await db
    .prepare(OAUTH_SQL.takeRefresh)
    .bind(hash, now)
    .first<{ grantId: number; expiresAt: number }>();
  let replay = false;
  if (!row) {
    const used = await db
      .prepare(OAUTH_SQL.refreshState)
      .bind(hash)
      .first<{ grantId: number; expiresAt: number; usedAt: number }>();
    if (!used) throw new GrantError('invalid_grant', 'Unknown refresh token');
    // A client that retried a lost response, or raced itself, within seconds: tolerated (new pair).
    replay = now - used.usedAt > REFRESH_REUSE_GRACE;
    row = used;
  }
  const grant = await db.prepare(OAUTH_SQL.grant).bind(row.grantId).first<GrantRow>();
  if (!grant || grant.revokedAt) throw new GrantError('invalid_grant', 'This approval was revoked');
  if (grant.clientId !== req.clientId)
    throw new GrantError('invalid_grant', 'Refresh token was issued to another client');
  if (replay) {
    await revokeGrant(db, grant.id);
    throw new GrantError('invalid_grant', 'Refresh token already used; the connection was revoked');
  }
  if (row.expiresAt <= now) throw new GrantError('invalid_grant', 'Refresh token expired');
  const granted = grant.scope.split(' ');
  if (req.scope?.some((s) => !granted.includes(s)))
    throw new GrantError('invalid_scope', 'Asked for more than was approved');
  if (req.resource && !req.sameResource(req.resource, grant.resource))
    throw new GrantError('invalid_target', 'resource does not match the approved one');
  return issueTokens(db, grant.id, grant.scope);
}

/** Resolves a bearer token to the user and grant it acts for. One indexed query. */
export async function verifyAccessToken(
  db: Db,
  token: string,
  waitUntil: (p: Promise<unknown>) => void,
): Promise<Principal | null> {
  if (!token.startsWith(ACCESS_PREFIX) || !/^[A-Za-z0-9_-]{40,100}$/.test(token)) return null;
  const now = clock.now();
  const row = await db
    .prepare(OAUTH_SQL.access)
    .bind(await sha256Hex(token))
    .first<{
      grantId: number;
      expiresAt: number;
      userId: number;
      scope: string;
      resource: string;
      lastUsedAt: number | null;
      clientId: string;
      clientName: string;
      email: string;
      displayName: string;
      isSuperadmin: number;
    }>();
  if (!row || row.expiresAt <= now) return null;
  if (!row.lastUsedAt || now - row.lastUsedAt >= TOUCH_EVERY)
    waitUntil(db.prepare(OAUTH_SQL.touchGrant).bind(now, row.grantId).run());
  return {
    grantId: row.grantId,
    userId: row.userId,
    email: row.email,
    displayName: row.displayName,
    isSuperadmin: row.isSuperadmin === 1,
    scopes: row.scope.split(' ') as Scope[],
    resource: row.resource,
    clientId: row.clientId,
    clientName: row.clientName,
  };
}

/** RFC 7009. Revoking either token of a grant ends the whole connection. Unknown tokens are fine. */
export async function revokeToken(db: Db, token: string, clientId: string): Promise<void> {
  if (token.length > 100) return;
  const row = await db
    .prepare(OAUTH_SQL.tokenGrant)
    .bind(await sha256Hex(token))
    .first<{ grantId: number }>();
  if (!row) return;
  const grant = await db.prepare(OAUTH_SQL.grant).bind(row.grantId).first<GrantRow>();
  if (grant && grant.clientId === clientId) await revokeGrant(db, grant.id);
}

/** Nightly housekeeping statements. */
export function oauthPruneStatements(db: D1Database, now: number) {
  return [
    db.prepare(OAUTH_SQL.pruneCodes).bind(now - 86400),
    db.prepare(OAUTH_SQL.pruneTokens).bind(now),
    db.prepare(OAUTH_SQL.pruneRevoked).bind(now - 30 * 86400),
  ];
}
