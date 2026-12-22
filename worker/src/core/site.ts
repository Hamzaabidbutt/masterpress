/**
 * Host → site resolution (docs/ARCHITECTURE.md §1.2).
 * Order: isolate cache (60 s, negative results too) → KV `host:<hostname>` → D1 fallback.
 * Page views NEVER write KV: the KV entries are written only by admin changes (publishSiteConfig) and
 * the nightly resync job, so the free-plan 1k writes/day budget is untouched by traffic.
 */
import { IsolateCache } from './isolate-cache';

export interface SiteConfig {
  id: number;
  handle: string;
  name: string;
  status: 'active' | 'maintenance' | 'archived';
  shard: string;
  theme: string;
  locale: string;
  timezone: string;
  /** Canonical hostname. Requests on other hosts of the site 301 here. */
  primaryHost: string | null;
}

export const HOST_TTL_MS = 60_000;
export const hostCache = new IsolateCache<SiteConfig | null>(HOST_TTL_MS, 1000);

const HOST_RE =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** Lower-cases, strips the port and a trailing dot. Returns null for anything that isn't a hostname. */
export function normalizeHost(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let h = raw.trim().toLowerCase();
  if (h.startsWith('[')) return null; // IPv6 literal: never a site
  const colon = h.indexOf(':');
  if (colon !== -1) h = h.slice(0, colon);
  if (h.endsWith('.')) h = h.slice(0, -1);
  return HOST_RE.test(h) ? h : null;
}

export interface SiteLookup {
  kvGet(key: string): Promise<SiteConfig | null>;
  d1ByHost(host: string): Promise<SiteConfig | null>;
}

export async function resolveHost(
  lookup: SiteLookup,
  rawHost: string | null | undefined,
): Promise<SiteConfig | null> {
  const host = normalizeHost(rawHost);
  if (!host) return null;
  const cached = hostCache.get(host);
  if (cached !== undefined) return cached;

  let site = await lookup.kvGet(`host:${host}`);
  if (!site) site = await lookup.d1ByHost(host);
  if (site && site.status === 'archived') site = null;
  hostCache.set(host, site);
  return site;
}

export const SITE_COLUMNS =
  's.id AS id, s.handle AS handle, s.name AS name, s.status AS status, s.shard AS shard, s.theme AS theme, ' +
  's.locale AS locale, s.timezone AS timezone, ' +
  '(SELECT p.hostname FROM domains p WHERE p.site_id = s.id AND p.is_primary = 1) AS primaryHost';

/** Indexed: domains.hostname is UNIQUE. */
export const SQL_SITE_BY_HOST = `SELECT ${SITE_COLUMNS} FROM domains d JOIN sites s ON s.id = d.site_id WHERE d.hostname = ? AND s.deleted_at IS NULL`;
export const SQL_SITE_BY_ID = `SELECT ${SITE_COLUMNS} FROM sites s WHERE s.id = ? AND s.deleted_at IS NULL`;

export function envLookup(env: { CONFIG: KVNamespace; DB: D1Database }): SiteLookup {
  return {
    kvGet: (key) => env.CONFIG.get<SiteConfig>(key, { type: 'json', cacheTtl: 300 }),
    d1ByHost: (host) => env.DB.prepare(SQL_SITE_BY_HOST).bind(host).first<SiteConfig>(),
  };
}

const answered = new Set<string>();
/**
 * A request that got here proves the domain is routed to this Worker, however that was set up (by the
 * admin or by hand in the Cloudflare dashboard). Looked at once per host and isolate; writes only the first time.
 */
export async function markConnected(db: D1Database, host: string): Promise<void> {
  if (answered.has(host)) return;
  if (answered.size > 1000) answered.clear();
  answered.add(host);
  try {
    await db
      .prepare("UPDATE domains SET status = 'active' WHERE hostname = ? AND status <> 'active'")
      .bind(host)
      .run();
  } catch (e) {
    answered.delete(host);
    console.error('domain status', (e as Error).message);
  }
}

/**
 * Admin-only: rewrite the KV config for one site (site:<id> + host:<hostname> per domain) and drop
 * hosts that no longer belong to it. Cost: (domains + 1) KV writes per site/domain change.
 */
export async function publishSiteConfig(
  env: { CONFIG: KVNamespace; DB: D1Database },
  siteId: number,
  removedHosts: string[] = [],
): Promise<void> {
  const site = await env.DB.prepare(SQL_SITE_BY_ID).bind(siteId).first<SiteConfig>();
  const { results } = await env.DB.prepare('SELECT hostname FROM domains WHERE site_id = ?')
    .bind(siteId)
    .all<{ hostname: string }>();
  const ops: Promise<unknown>[] = [];
  if (!site) {
    ops.push(env.CONFIG.delete(`site:${siteId}`));
    for (const r of results) ops.push(env.CONFIG.delete(`host:${r.hostname.toLowerCase()}`));
  } else {
    const json = JSON.stringify(site);
    ops.push(env.CONFIG.put(`site:${siteId}`, json));
    for (const r of results) ops.push(env.CONFIG.put(`host:${r.hostname.toLowerCase()}`, json));
  }
  for (const h of removedHosts) ops.push(env.CONFIG.delete(`host:${h.toLowerCase()}`));
  await Promise.all(ops);
  for (const r of results) hostCache.delete(r.hostname.toLowerCase());
  for (const h of removedHosts) hostCache.delete(h.toLowerCase());
}
