/**
 * Admin API plumbing: per-request DB session (read-your-writes via bookmark), security headers,
 * CSRF, session loading, site context + RBAC.
 */
import { type Actor, type Capability, can } from '@masterpress/shared/auth';
import type { Role } from '@masterpress/shared/schemas';
import type { Context, MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { type AuditEntry, auditStatement } from '../auth/audit';
import { ipHash } from '../auth/crypto';
import { loadSession, SESSION_COOKIE, type SessionUser } from '../auth/sessions';
import { normalizeHost } from '../core/site';
import type { Env } from '../env';
import type { Principal } from '../oauth/tokens';

export interface SiteCtx {
  id: number;
  shard: string;
  name: string;
  locale: string;
  timezone: string;
}

export type AppEnv = {
  Bindings: Env;
  Variables: {
    /** Control-DB session handle (Sessions API). */
    cdb: D1DatabaseSession | D1Database;
    user: SessionUser | null;
    actor: Actor;
    site: SiteCtx;
  };
};
export type Ctx = Context<AppEnv>;

/**
 * Requests the MCP server makes to this API on behalf of an OAuth grant. Keyed by the Request object
 * itself, which only server code can create, so nothing from the network can claim a principal.
 */
const principals = new WeakMap<Request, Principal>();

/** Paths an AI app may reach through MCP tools: site content, and who the user is. */
const PRINCIPAL_PATHS = /^\/api\/v1\/(site\/|auth\/me$)/;
/** People, backups and imports stay with people: no scope lets an AI app change these. */
const PRINCIPAL_NEVER = /^\/api\/v1\/site\/(members|invites|backups|imports)(\/|$)/;
/** How the site looks and works, as opposed to what it says. */
const MANAGE_PATHS =
  /^\/api\/v1\/site\/(appearance|menus|settings|cache|comments|types|taxonomies|field-groups|seo\/settings)(\/|$)/;

export function internalRequest(url: string, init: RequestInit, principal: Principal): Request {
  const req = new Request(url, init);
  principals.set(req, principal);
  return req;
}

export function principalOf(c: Context<AppEnv>): Principal | undefined {
  return principals.get(c.req.raw);
}

const BOOKMARK_RE = /^[\w.:-]{1,200}$/;

export const dbSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  const bm = c.req.header('x-mp-bookmark');
  const db = c.env.DB;
  const session =
    typeof db.withSession === 'function'
      ? db.withSession(bm && BOOKMARK_RE.test(bm) ? bm : 'first-primary')
      : null;
  c.set('cdb', session ?? db);
  await next();
  const out = session?.getBookmark();
  if (out) c.header('x-mp-bookmark', out);
};

export const adminHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  c.header('cache-control', 'no-store');
  c.header('x-content-type-options', 'nosniff');
  c.header('referrer-policy', 'same-origin');
  c.header('x-frame-options', 'DENY');
  c.header('cross-origin-opener-policy', 'same-origin');
  c.header('permissions-policy', 'camera=(), microphone=(), geolocation=(), interest-cohort=()');
  if (c.env.ENVIRONMENT === 'production')
    c.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
  // API answers (JSON, downloads, the import proxy) are never documents: if one is ever opened as a page
  // it gets no scripts, no subresources and an opaque origin. The SPA shell sets its own policy.
  if (!c.res.headers.has('content-security-policy'))
    c.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'; sandbox");
};

/** Origins the admin accepts. Production: https://ADMIN_HOST only. */
export function adminOrigins(env: Env, reqUrl: string): string[] {
  const host = normalizeHost(env.ADMIN_HOST) ?? env.ADMIN_HOST;
  const origins = [`https://${host}`];
  if (env.ENVIRONMENT !== 'production') {
    const u = new URL(reqUrl);
    if (normalizeHost(u.host) === host) origins.push(u.origin);
  }
  return origins;
}

export function rpId(env: Env): string {
  return normalizeHost(env.ADMIN_HOST) ?? env.ADMIN_HOST;
}

/**
 * CSRF: every non-safe method needs (1) an Origin equal to the admin origin, (2) the custom
 * `X-MP-Request: 1` header (forces a CORS preflight cross-site, which we never grant), and
 * (3) Sec-Fetch-Site, when sent, of same-origin. Session cookie is SameSite=Strict on top.
 */
export const csrf: MiddlewareHandler<AppEnv> = async (c, next) => {
  const m = c.req.method;
  const p = principals.get(c.req.raw);
  if (p) {
    // No browser and no cookie: CSRF can't apply. The grant's scope decides instead.
    const path = new URL(c.req.url).pathname;
    if (!PRINCIPAL_PATHS.test(path))
      throw new HTTPException(403, { message: 'Not available to connected apps' });
    if (m !== 'GET' && m !== 'HEAD') {
      if (PRINCIPAL_NEVER.test(path))
        throw new HTTPException(403, { message: 'Not available to connected apps' });
      const manage = MANAGE_PATHS.test(path);
      if (!p.scopes.includes(manage ? 'site:manage' : 'content:write'))
        throw new HTTPException(403, {
          message: manage
            ? 'This connection may not change the site itself. Disconnect the app in masterPress and connect it again to allow that.'
            : 'This connection is read-only',
        });
    }
    return next();
  }
  if (m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS') {
    const origin = c.req.header('origin');
    const sfs = c.req.header('sec-fetch-site');
    if (
      !origin ||
      !adminOrigins(c.env, c.req.url).includes(origin) ||
      c.req.header('x-mp-request') !== '1' ||
      (sfs !== undefined && sfs !== 'same-origin')
    ) {
      throw new HTTPException(403, { message: 'CSRF check failed' });
    }
  }
  await next();
};

export const sessionLoader: MiddlewareHandler<AppEnv> = async (c, next) => {
  const p = principals.get(c.req.raw);
  if (p) {
    c.set('user', {
      sessionId: `oauth:${p.grantId}`,
      userId: p.userId,
      email: p.email,
      displayName: p.displayName,
      isSuperadmin: p.isSuperadmin,
    });
    return next();
  }
  const user = await loadSession(c.get('cdb'), getCookie(c, SESSION_COOKIE), (p) =>
    c.executionCtx.waitUntil(p),
  );
  c.set('user', user);
  await next();
};

export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get('user')) throw new HTTPException(401, { message: 'Sign in required' });
  await next();
};

export const requireSuperadmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  const u = c.get('user');
  if (!u) throw new HTTPException(401, { message: 'Sign in required' });
  if (!u.isSuperadmin) throw new HTTPException(403, { message: 'Superadmin only' });
  c.set('actor', { userId: u.userId, isSuperadmin: true, role: null });
  await next();
};

/**
 * Site context from `X-MP-Site`. Members get their role; superadmins may act on any live site.
 * Anyone else gets 404 (not 403), so site ids can't be probed.
 */
export const siteContext: MiddlewareHandler<AppEnv> = async (c, next) => {
  const u = c.get('user');
  if (!u) throw new HTTPException(401, { message: 'Sign in required' });
  const raw = c.req.header('x-mp-site');
  const siteId = raw && /^\d{1,12}$/.test(raw) ? Number(raw) : 0;
  if (!siteId) throw new HTTPException(400, { message: 'X-MP-Site header required' });
  const row = await c
    .get('cdb')
    .prepare(
      `SELECT s.id, s.shard, s.name, s.locale, s.timezone, m.role FROM sites s
       LEFT JOIN memberships m ON m.site_id = s.id AND m.user_id = ?
       WHERE s.id = ? AND s.deleted_at IS NULL`,
    )
    .bind(u.userId, siteId)
    .first<{
      id: number;
      shard: string;
      name: string;
      locale: string;
      timezone: string;
      role: Role | null;
    }>();
  if (!row || (!row.role && !u.isSuperadmin)) throw new HTTPException(404, { message: 'Site not found' });
  c.set('site', { id: row.id, shard: row.shard, name: row.name, locale: row.locale, timezone: row.timezone });
  c.set('actor', { userId: u.userId, isSuperadmin: u.isSuperadmin, role: row.role });
  await next();
};

export function requireCap(cap: Capability): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!can(c.get('actor'), cap)) throw new HTTPException(403, { message: `Missing capability ${cap}` });
    await next();
  };
}

export async function clientIpHash(c: Ctx): Promise<string | null> {
  return ipHash(c.env.SESSION_SECRET, c.req.header('cf-connecting-ip'));
}

export async function audit(c: Ctx, e: Omit<AuditEntry, 'ipHash' | 'userId'> & { userId?: number | null }) {
  await auditStatement(c.get('cdb'), {
    userId: c.get('user')?.userId ?? null,
    ...e,
    ipHash: await clientIpHash(c),
  }).run();
}

/** Raw request body with a byte cap (checked against Content-Length first, then the actual size). */
export async function readText(c: Ctx, maxBytes: number): Promise<string> {
  const len = Number(c.req.header('content-length') ?? 0);
  if (len > maxBytes) throw new HTTPException(413, { message: 'Body too large' });
  const buf = await c.req.arrayBuffer();
  if (buf.byteLength > maxBytes) throw new HTTPException(413, { message: 'Body too large' });
  return new TextDecoder().decode(buf);
}

/** Parse a JSON body with a size cap and a Zod schema. */
export async function readJson<T>(
  c: Ctx,
  schema: { parse(v: unknown): T },
  maxBytes = 64 * 1024,
): Promise<T> {
  const text = await readText(c, maxBytes);
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new HTTPException(400, { message: 'Invalid JSON' });
  }
  return schema.parse(data);
}

/**
 * The site's content database handle. v1: every site lives in DB, so this is the same Sessions-API
 * handle as the control DB (one bookmark, one batch can span content + version bump).
 */
export function contentDb(c: Ctx): D1Database | D1DatabaseSession {
  const site = c.get('site');
  if (site.shard === 'DB') return c.get('cdb');
  const binding = (c.env as unknown as Record<string, D1Database | undefined>)[site.shard];
  if (!binding || !/^DB_\d+$/.test(site.shard))
    throw new HTTPException(500, { message: 'Site shard is not bound' });
  return binding.withSession('first-primary');
}

/** True when content statements and the version bump can share one atomic batch. */
export function sameDb(c: Ctx): boolean {
  return c.get('site').shard === 'DB';
}
