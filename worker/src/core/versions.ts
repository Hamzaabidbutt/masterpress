/**
 * Site version counters (docs/ARCHITECTURE.md §1.3).
 * All counters are monotonic. Freshness checks use >= so an isolate holding an OLDER copy of the
 * site's versions never treats a NEWER page as stale (no refresh loops).
 */

export interface SiteVersions {
  /** content_version: any public output may have changed. Edge-cache freshness. */
  cv: number;
  /** listing_versions: per-scope counters ("_all", "type:<t>", "term:<id>"). */
  lv: Record<string, number>;
  /** render_generation: theme/layout/menu/identity change → everything stale. */
  gen: number;
  /** config_version: redirects map / site config reload. */
  cfg: number;
}

/** What a rendered page records about the versions it was built from (stored as R2 metadata / cache header). */
export interface PageStamp {
  cv: number;
  gen: number;
  /** Listing scopes the page used, with the scope version at render time. */
  deps: Record<string, number>;
  /** RENDER_BUILD that made it (stored copies only). */
  build?: string;
}

/** `tax:<name>` changes only with per-term SEO (indexability), which taxonomy sitemaps depend on. */
export const SCOPE_RE = /^(_all|type:[a-z][a-z0-9_]{0,31}|tax:[a-z][a-z0-9_]{0,31}|term:\d{1,15})$/;
/** Above this many term scopes a page's deps collapse to its type scope (bounds R2 metadata size). */
export const MAX_TERM_DEPS = 8;

/**
 * Combines what an isolate knew with a newer read. Counters only move forward, so each takes the max,
 * which keeps a lagging read replica from moving them back.
 *
 * Exception: listing counters come from the newer render generation as a whole; only within one
 * generation are they merged by max. In normal operation that changes nothing: a read showing
 * generation g+1 was taken after every write that reported generation g, so its counters are already
 * >= ours (and the other way round). It matters after a D1 Time Travel restore, when the counters go
 * back: `pnpm recover` jumps the generation (docs/OPERATIONS.md), and isolates then drop the listing
 * counters from before the restore, even if a lagging replica shows them again.
 */
export function mergeVersions(a: SiteVersions | undefined, b: SiteVersions): SiteVersions {
  if (!a) return b;
  if (b.gen !== a.gen) {
    const newer = b.gen > a.gen ? b : a;
    return { cv: Math.max(a.cv, b.cv), gen: newer.gen, cfg: Math.max(a.cfg, b.cfg), lv: { ...newer.lv } };
  }
  const lv: Record<string, number> = { ...a.lv };
  for (const [k, v] of Object.entries(b.lv)) lv[k] = Math.max(lv[k] ?? 0, v);
  return { cv: Math.max(a.cv, b.cv), gen: Math.max(a.gen, b.gen), cfg: Math.max(a.cfg, b.cfg), lv };
}

/** Edge-cache entry freshness: entry rendered at cv is fresh unless the site has moved past it. */
export function isCacheFresh(entryCv: number, site: SiteVersions): boolean {
  return entryCv >= site.cv;
}

/** Stored (R2) page freshness: generation and every recorded listing dependency must be current. */
export function isStampFresh(stamp: PageStamp, site: SiteVersions): boolean {
  if (stamp.gen < site.gen) return false;
  for (const scope in stamp.deps) {
    if ((stamp.deps[scope] ?? 0) < (site.lv[scope] ?? 0)) return false;
  }
  return true;
}

/** Collects listing scopes used while rendering one page. Loaders call deps.add(scope). */
export class DepTracker {
  private readonly scopes = new Set<string>();
  add(scope: string): void {
    if (!SCOPE_RE.test(scope)) throw new Error(`Invalid dependency scope ${scope}`);
    this.scopes.add(scope);
  }
  /** Stamp deps with the versions the render saw. Collapses many term scopes into their type scope(s). */
  stamp(site: SiteVersions, typeForTerms: string[] = ['post']): Record<string, number> {
    let scopes = [...this.scopes];
    const termScopes = scopes.filter((s) => s.startsWith('term:'));
    if (termScopes.length > MAX_TERM_DEPS) {
      scopes = scopes.filter((s) => !s.startsWith('term:'));
      for (const t of typeForTerms) if (!scopes.includes(`type:${t}`)) scopes.push(`type:${t}`);
    }
    const out: Record<string, number> = {};
    for (const s of scopes) out[s] = site.lv[s] ?? 0;
    return out;
  }
}

/** Scopes a post change must bump: every listing that could include it before or after the change. */
export function scopesForPostChange(type: string, termIdsBefore: number[], termIdsAfter: number[]): string[] {
  const set = new Set<string>(['_all', `type:${type}`]);
  for (const id of termIdsBefore) set.add(`term:${id}`);
  for (const id of termIdsAfter) set.add(`term:${id}`);
  return [...set];
}

/**
 * Builds the single atomic UPDATE that bumps versions (one D1 statement, zero KV writes).
 * listing_versions is updated with json_set so concurrent publishes can't lose increments.
 */
export function bumpStatement(
  siteId: number,
  opts: { scopes?: string[]; generation?: boolean; config?: boolean },
  now: number,
): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  let lv = 'listing_versions';
  for (const scope of opts.scopes ?? []) {
    if (!SCOPE_RE.test(scope)) throw new Error(`Invalid scope ${scope}`);
    const path = `$."${scope}"`;
    lv = `json_set(${lv}, ?, COALESCE(json_extract(listing_versions, ?), 0) + 1)`;
    params.push(path, path);
  }
  const sql =
    `UPDATE sites SET content_version = content_version + 1, listing_versions = ${lv}, ` +
    `render_generation = render_generation + ?, config_version = config_version + ?, updated_at = ? ` +
    'WHERE id = ? RETURNING content_version AS cv, listing_versions AS lv, render_generation AS gen, config_version AS cfg';
  params.push(opts.generation ? 1 : 0, opts.config ? 1 : 0, now, siteId);
  return { sql, params };
}

export function parseVersionsRow(row: { cv: number; lv: string; gen: number; cfg: number }): SiteVersions {
  let lv: Record<string, number> = {};
  try {
    lv = JSON.parse(row.lv) as Record<string, number>;
  } catch {
    lv = {};
  }
  return { cv: row.cv, lv, gen: row.gen, cfg: row.cfg };
}
