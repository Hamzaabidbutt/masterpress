/**
 * `pnpm recover`: what to run after a D1 Time Travel restore (docs/OPERATIONS.md). Pure functions, so
 * the Worker tests can run the same statements against a real D1 and KV.
 *
 * A restore moves each site's version counters back. Edge and R2 copies made after the restore point
 * carry higher numbers and would look fresh until the counters caught up. Moving every counter to a
 * value derived from the clock puts it above anything issued before: counters grow by one per change,
 * and the free plan's 100k D1 writes a day is far below one change per millisecond.
 *
 * KV holds a copy of each site's routing config (host:<name>, site:<id>) that a restore does not
 * touch, so it is rewritten from the restored database, and keys the database no longer backs go.
 */

/** Same columns, in the same order, as SITE_COLUMNS in worker/src/core/site.ts (a test checks it). */
export const RECOVER_SITE_COLUMNS =
  's.id AS id, s.handle AS handle, s.name AS name, s.status AS status, s.shard AS shard, s.theme AS theme, ' +
  's.locale AS locale, s.timezone AS timezone, ' +
  '(SELECT p.hostname FROM domains p WHERE p.site_id = s.id AND p.is_primary = 1) AS primaryHost';

export const RECOVER_SITES_SQL = `SELECT ${RECOVER_SITE_COLUMNS} FROM sites s WHERE s.deleted_at IS NULL`;
export const RECOVER_DOMAINS_SQL =
  'SELECT d.hostname AS hostname, d.site_id AS siteId FROM domains d JOIN sites s ON s.id = d.site_id WHERE s.deleted_at IS NULL';

export function recoverBumpSql(nowMs: number): string {
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0) throw new Error('recover: bad clock value');
  const t = String(nowMs);
  return (
    `UPDATE sites SET content_version = max(content_version + 1, ${t}), ` +
    `render_generation = max(render_generation + 1, ${t}), ` +
    `config_version = max(config_version + 1, ${t}), updated_at = ${Math.floor(nowMs / 1000)}`
  );
}

export interface RecoverSiteRow {
  id: number;
  [column: string]: unknown;
}

export interface KvPlan {
  put: Array<{ key: string; value: string }>;
  delete: string[];
}

/** The KV writes that make `host:` and `site:` keys match the restored database exactly. */
export function recoverKvPlan(
  sites: RecoverSiteRow[],
  domains: Array<{ hostname: string; siteId: number }>,
  existingKeys: string[],
): KvPlan {
  const byId = new Map(sites.map((s) => [s.id, JSON.stringify(s)]));
  const put: KvPlan['put'] = [];
  for (const [id, json] of byId) put.push({ key: `site:${id}`, value: json });
  for (const d of domains) {
    const json = byId.get(d.siteId);
    if (json) put.push({ key: `host:${d.hostname.toLowerCase()}`, value: json });
  }
  const keep = new Set(put.map((p) => p.key));
  const del = existingKeys.filter((k) => (k.startsWith('host:') || k.startsWith('site:')) && !keep.has(k));
  return { put, delete: del };
}
