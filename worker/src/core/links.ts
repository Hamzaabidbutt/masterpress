/**
 * Broken-link checker. Post saves keep an inventory of each post's links (`links`, via syncLinks); the
 * 5-minute cron checks the ones that are due:
 *  - internal links (relative, or absolute on one of the site's hosts) are resolved against the database
 *    the way the public renderer resolves paths — posts, terms, redirects, archives, author pages —
 *    in ONE D1 batch per shard, with no HTTP request at all;
 *  - external links get one HEAD request each (GET when a server refuses HEAD), with redirects not
 *    followed (a 3xx counts as working), a short timeout, and every fetch metered against the tick budget.
 * Results are written back in one batch. Healthy links are rechecked weekly, failures daily, and
 * throttled answers (429/503) are retried later without being reported.
 */
import type { Fetcher, Meter } from '../cron/budget';
import { canonicalPath } from '../public/http';
import { matchRedirect, type RedirectRule } from '../seo/redirects';

export const RECHECK_OK_SEC = 7 * 86400;
export const RECHECK_BROKEN_SEC = 86400;
export const RETRY_LATER_SEC = 6 * 3600;
/** External checks per tick at most (the brief's ≤ 40; less when other tasks used the fetch budget). */
export const MAX_EXTERNAL_PER_TICK = 20;
/** Due links read per shard per tick. */
export const LINKS_PER_PROBE = 40;
const TIMEOUT_MS = 8000;
const CONCURRENCY = 6; // Workers allow 6 simultaneous outgoing connections
export const USER_AGENT = 'masterPress-LinkChecker/1.0';

export interface DueLink {
  siteId: number;
  postId: number;
  hash: string;
  url: string;
  internal: number;
}

export interface LinkResult {
  status: number | null;
  error: string | null;
  /** Throttled / temporarily unavailable: keep the previous result, try again later. */
  later?: boolean;
}

const SYSTEM_ROUTE = /^\/(search|robots\.txt|llms(-full)?\.txt|sitemap[\w.-]*\.xml|[a-f0-9]{8,128}\.txt)$/;

/** The path a link points at on its own site (query and fragment dropped), or null if unusable. */
export function internalPath(url: string): string | null {
  let raw = url;
  if (/^https?:\/\//i.test(raw)) {
    try {
      raw = new URL(raw).pathname;
    } catch {
      return null;
    }
  }
  raw = raw.split(/[?#]/, 1)[0] ?? '';
  if (!raw.startsWith('/') || raw.startsWith('//')) return null;
  return canonicalPath(raw);
}

/** Splits /x/page/2 and /x/feed[/atom|/json] down to the listing path they belong to. */
function listingPath(path: string): string {
  const p = path.replace(/\/feed(\/(atom|json))?$/, '').replace(/\/page\/\d{1,5}$/, '');
  return p || '/';
}

/** One statement per internal link: what in the site could answer this path. */
const SQL_RESOLVE = `SELECT
  (SELECT 1 FROM posts WHERE site_id = ?1 AND path = ?2 AND status = 'published') AS post,
  (SELECT 1 FROM terms WHERE site_id = ?1 AND path = ?2) AS term,
  (SELECT 1 FROM authors WHERE site_id = ?1 AND author_slug = ?4) AS author,
  (SELECT status FROM redirects WHERE site_id = ?1 AND source = ?3 AND match = 'exact' AND active = 1) AS exact,
  (SELECT status FROM redirects WHERE site_id = ?1 AND active = 1 AND match = 'prefix' AND substr(?3, 1, length(source) + 1) = source || '/'
     ORDER BY length(source) DESC LIMIT 1) AS prefix`;
const SQL_SITE_ROUTES = `SELECT 'type' AS kind, rewrite_base AS v FROM post_types
  WHERE site_id = ?1 AND has_archive = 1 AND public = 1
  UNION ALL SELECT 'regex', json_object('id', id, 'status', status, 'target', target, 'source', source) FROM redirects
  WHERE site_id = ?1 AND active = 1 AND match = 'regex'`;

/** Resolves every internal link of one shard in a single D1 batch. */
export async function resolveInternal(db: D1Database, links: DueLink[]): Promise<Map<DueLink, LinkResult>> {
  const out = new Map<DueLink, LinkResult>();
  const todo: Array<{ l: DueLink; path: string }> = [];
  for (const l of links) {
    const path = internalPath(l.url);
    if (path === null) out.set(l, { status: null, error: 'Invalid link' });
    else if (path === '/' || SYSTEM_ROUTE.test(path)) out.set(l, { status: 200, error: null });
    else todo.push({ l, path });
  }
  if (!todo.length) return out;
  const sites = [...new Set(todo.map((t) => t.l.siteId))];
  const res = await db.batch([
    ...sites.map((s) => db.prepare(SQL_SITE_ROUTES).bind(s)),
    ...todo.map(({ l, path }) => {
      const list = listingPath(path);
      const author = /^\/author\/([^/]+)$/.exec(list)?.[1] ?? '';
      return db.prepare(SQL_RESOLVE).bind(l.siteId, list, path, author);
    }),
  ]);
  const routes = new Map<number, { bases: Set<string>; regex: RedirectRule[] }>();
  sites.forEach((s, i) => {
    const rows = (res[i]?.results ?? []) as Array<{ kind: string; v: string }>;
    routes.set(s, {
      bases: new Set(rows.filter((r) => r.kind === 'type').map((r) => `/${r.v}`)),
      regex: rows.filter((r) => r.kind === 'regex').map((r) => JSON.parse(r.v) as RedirectRule),
    });
  });
  todo.forEach(({ l, path }, i) => {
    const row = res[sites.length + i]?.results[0] as
      | {
          post: number | null;
          term: number | null;
          author: number | null;
          exact: number | null;
          prefix: number | null;
        }
      | undefined;
    const list = listingPath(path);
    const r = routes.get(l.siteId);
    if (row?.post || row?.term || row?.author || r?.bases.has(list)) {
      out.set(l, { status: 200, error: null });
      return;
    }
    const redirect = row?.exact ?? row?.prefix ?? null;
    if (redirect) {
      out.set(l, { status: redirect, error: null });
      return;
    }
    const hit = matchRedirect(path, null, null, r?.regex ?? []);
    out.set(l, hit ? { status: hit.status, error: null } : { status: 404, error: null });
  });
  return out;
}

/** Hosts a public link checker must never be pointed at (Workers can't reach them anyway). */
export function blockedHost(url: string): boolean {
  let host: string;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
    host = u.hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return true;
  }
  return (
    !host.includes('.') || // also catches an empty host
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.internal') ||
    /^\[/.test(host) ||
    /^(0|10|127)\.\d+\.\d+\.\d+$/.test(host) ||
    /^169\.254\.\d+\.\d+$/.test(host) ||
    /^192\.168\.\d+\.\d+$/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(host) || // carrier-grade NAT
    /^198\.1[89]\.\d+\.\d+$/.test(host) || // benchmarking
    /^(22[4-9]|2[3-5]\d)\.\d+\.\d+\.\d+$/.test(host) // multicast, reserved, broadcast
  );
}

async function probe(fetcher: Fetcher, url: string, method: 'HEAD' | 'GET') {
  const res = await fetcher(url, {
    method,
    redirect: 'manual',
    headers: { 'user-agent': USER_AGENT, accept: '*/*' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  await res.body?.cancel();
  return res.status;
}

/**
 * Checks external URLs (deduplicated) while `more()` allows another fetch. Returns results by URL;
 * URLs left unchecked are simply absent (they stay due for the next tick).
 */
export async function checkExternal(
  urls: string[],
  fetcher: Fetcher,
  more: () => boolean,
): Promise<Map<string, LinkResult>> {
  const out = new Map<string, LinkResult>();
  const queue = [...new Set(urls)];
  const worker = async () => {
    for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
      if (blockedHost(url)) {
        out.set(url, { status: null, error: 'Blocked host' });
        continue;
      }
      if (!more()) return;
      try {
        let status = await probe(fetcher, url, 'HEAD');
        // Some servers refuse HEAD; ask once more with GET (body discarded unread).
        if ((status === 403 || status === 405 || status === 501) && more())
          status = await probe(fetcher, url, 'GET');
        out.set(
          url,
          status === 429 || status === 503 ? { status, error: null, later: true } : { status, error: null },
        );
      } catch (e) {
        const msg =
          (e as Error).name === 'TimeoutError' ? 'Timed out' : (e as Error).message || 'Network error';
        out.set(url, { status: null, error: msg.slice(0, 200) });
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return out;
}

export const isBroken = (r: LinkResult) => !r.later && (r.error !== null || (r.status ?? 0) >= 400);

/** One UPDATE per link, all in one batch. */
export function resultStatements(db: D1Database, results: Array<[DueLink, LinkResult]>, now: number) {
  return results.map(([l, r]) =>
    r.later
      ? db
          .prepare('UPDATE links SET next_check_at = ? WHERE site_id = ? AND post_id = ? AND url_hash = ?')
          .bind(now + RETRY_LATER_SEC, l.siteId, l.postId, l.hash)
      : db
          .prepare(
            `UPDATE links SET http_status = ?, error = ?, checked_at = ?, next_check_at = ?
             WHERE site_id = ? AND post_id = ? AND url_hash = ?`,
          )
          .bind(
            r.status,
            r.error,
            now,
            now + (isBroken(r) ? RECHECK_BROKEN_SEC : RECHECK_OK_SEC) + Math.floor(Math.random() * 3600),
            l.siteId,
            l.postId,
            l.hash,
          ),
  );
}

/** Checks one shard's due links within the meter; returns how many were checked. */
export async function checkDueLinks(
  db: D1Database,
  due: DueLink[],
  now: number,
  opts: { fetcher: Fetcher; meter: Meter; maxExternal?: number },
): Promise<{ checked: number; broken: number }> {
  if (!due.length || !opts.meter.fits({ d1: 2, internal: 2 })) return { checked: 0, broken: 0 };
  const internal = due.filter((l) => l.internal);
  const external = due.filter((l) => !l.internal);
  const results: Array<[DueLink, LinkResult]> = [];
  if (internal.length) results.push(...(await resolveInternal(db, internal)));

  let fetches = 0;
  const max = opts.maxExternal ?? MAX_EXTERNAL_PER_TICK;
  // Keep one D1 query in reserve for writing the results.
  const more = () => fetches < max && opts.meter.fits({ fetch: 1, d1: 1, internal: 1 }) && ++fetches > 0;
  const ext = await checkExternal(
    external.map((l) => l.url),
    opts.fetcher,
    more,
  );
  for (const l of external) {
    const r = ext.get(l.url);
    if (r) results.push([l, r]);
  }
  if (results.length) await db.batch(resultStatements(db, results, now));
  return { checked: results.length, broken: results.filter(([, r]) => isBroken(r)).length };
}
