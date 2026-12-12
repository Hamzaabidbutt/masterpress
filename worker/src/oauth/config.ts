/**
 * OAuth 2.1 for AI tools (MCP). The admin host is both the authorization server (issuer) and the
 * protected resource (`/mcp`). docs/MCP.md describes the flow.
 */
import { normalizeHost } from '../core/site';
import type { Env } from '../env';

/** What a connected app may do. Every call still runs with the user's own role on each site. */
export const SCOPES = {
  'content:read': 'Read sites, posts, pages, terms, media and SEO reports',
  'content:write': 'Create and edit posts, pages, terms and redirects; move posts to the trash',
} as const;
export type Scope = keyof typeof SCOPES;
export const ALL_SCOPES = Object.keys(SCOPES) as Scope[];

export const CODE_TTL = 300;
export const ACCESS_TTL = 3600;
export const REFRESH_TTL = 30 * 86400;
/** A refresh token presented again within this window is a client race, not a leak. */
export const REFRESH_REUSE_GRACE = 30;

export const ACCESS_PREFIX = 'mp_at_';
export const REFRESH_PREFIX = 'mp_rt_';
export const CODE_PREFIX = 'mp_ac_';
export const SECRET_PREFIX = 'mp_cs_';

/** Production: https://ADMIN_HOST. Elsewhere the request's own origin (http://localhost:8787 in dev). */
export function issuer(env: Env, reqUrl: string): string {
  const host = normalizeHost(env.ADMIN_HOST) ?? env.ADMIN_HOST;
  if (env.ENVIRONMENT === 'production') return `https://${host}`;
  return new URL(reqUrl).origin;
}

/** The canonical URI of the MCP server: the audience every access token is bound to (RFC 8707). */
export function resourceUrl(env: Env, reqUrl: string): string {
  return `${issuer(env, reqUrl)}/mcp`;
}

/**
 * Compares a client-supplied resource indicator with ours. Scheme and host are case-insensitive and a
 * trailing slash is tolerated, as the MCP spec asks servers to accept both forms.
 */
export function sameResource(given: string, canonical: string): boolean {
  try {
    const a = new URL(given);
    const b = new URL(canonical);
    if (a.search || a.hash) return false;
    const path = (p: string) => p.replace(/\/+$/, '') || '/';
    return a.protocol === b.protocol && a.host === b.host && path(a.pathname) === path(b.pathname);
  } catch {
    return false;
  }
}

/** Parses a space-separated scope list; null when it names a scope we don't offer. */
export function parseScope(raw: string | null | undefined): Scope[] | null {
  if (!raw?.trim()) return [];
  const out = new Set<Scope>();
  for (const s of raw.trim().split(/\s+/)) {
    if (!(s in SCOPES)) return null;
    out.add(s as Scope);
  }
  return ALL_SCOPES.filter((s) => out.has(s));
}

/** Writing implies reading: a grant is either read-only or read and write. */
export function normalizeGrantScope(scopes: Scope[]): Scope[] {
  return scopes.includes('content:write') ? ['content:read', 'content:write'] : ['content:read'];
}
