/**
 * IndexNow (Bing, Yandex, Seznam, Naver… share submissions). Saving a published post queues its URL
 * (and an unpublished/moved post its old URL) in `indexnow_queue` inside the save batch; the 5-minute
 * cron sends one POST per site with every queued URL, at most MAX_SITES_PER_TICK sites per tick, so
 * a burst of edits costs one subrequest. Sites with IndexNow off just have their queue cleared.
 */
import { parseSeoSettings } from '@masterpress/shared/seo';
import type { Env } from '../env';

export const INDEXNOW_ENDPOINT = 'https://api.indexnow.org/indexnow';
export const MAX_SITES_PER_TICK = 3;
/** The protocol allows 10,000 per request; keep one D1 read small. */
export const MAX_URLS_PER_SITE = 1000;

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface IndexNowResult {
  siteId: number;
  sent: number;
  dropped: number;
  status: number | null;
}

function shards(env: Env): Array<[string, D1Database]> {
  const out: Array<[string, D1Database]> = [['DB', env.DB]];
  for (const k of Object.keys(env))
    if (/^DB_\d+$/.test(k)) out.push([k, (env as unknown as Record<string, D1Database>)[k]!]);
  return out;
}

/** Distinct sites with queued URLs, via the queue's (site_id, url) primary key. */
export const SQL_INDEXNOW_SITES = 'SELECT DISTINCT site_id AS siteId FROM indexnow_queue LIMIT ?';

/** Worst-case cost of one site's flush: settings+urls batch, host lookup, clear; one POST. */
export const INDEXNOW_SITE_COST = { d1: 3, fetch: 1, internal: 3 } as const;

export async function flushIndexNow(
  env: Env,
  opts: {
    fetcher?: Fetcher;
    send?: boolean;
    /** Sites with work per shard, when the caller already probed (cron dispatcher). */
    sites?: Map<string, number[]>;
    /** Asked before each site; false stops the flush (tick budget). */
    more?: () => boolean;
  } = {},
): Promise<IndexNowResult[]> {
  const send = opts.send ?? env.ENVIRONMENT === 'production';
  const fetcher = opts.fetcher ?? ((u, i) => fetch(u, i));
  const results: IndexNowResult[] = [];
  for (const [shard, content] of shards(env)) {
    if (results.length >= MAX_SITES_PER_TICK) break;
    const sites = opts.sites
      ? (opts.sites.get(shard) ?? [])
          .slice(0, MAX_SITES_PER_TICK - results.length)
          .map((siteId) => ({ siteId }))
      : (
          await content
            .prepare(SQL_INDEXNOW_SITES)
            .bind(MAX_SITES_PER_TICK - results.length)
            .all<{ siteId: number }>()
        ).results;
    for (const { siteId } of sites) {
      if (opts.more && !opts.more()) return results;
      const [urlsR, settingsR] = await content.batch([
        content
          .prepare('SELECT url FROM indexnow_queue WHERE site_id = ? ORDER BY url LIMIT ?')
          .bind(siteId, MAX_URLS_PER_SITE),
        content.prepare("SELECT value FROM settings WHERE site_id = ? AND key = 'seo'").bind(siteId),
      ]);
      const paths = ((urlsR?.results ?? []) as Array<{ url: string }>).map((r) => r.url);
      let raw: unknown = {};
      try {
        raw = JSON.parse((settingsR?.results[0] as { value: string } | undefined)?.value ?? '{}');
      } catch {
        raw = {};
      }
      const seo = parseSeoSettings(raw);
      const host = await env.DB.prepare(
        "SELECT d.hostname FROM domains d JOIN sites s ON s.id = d.site_id WHERE d.site_id = ? AND d.is_primary = 1 AND s.status = 'active'",
      )
        .bind(siteId)
        .first<{ hostname: string }>();

      const clear = () =>
        content
          .prepare('DELETE FROM indexnow_queue WHERE site_id = ? AND url IN (SELECT value FROM json_each(?))')
          .bind(siteId, JSON.stringify(paths))
          .run();

      if (!seo.indexNow.enabled || !seo.indexNow.key || !host || !send) {
        await clear(); // off, no public host, or not production: nothing to notify
        results.push({ siteId, sent: 0, dropped: paths.length, status: null });
        continue;
      }
      const origin = `https://${host.hostname}`;
      const urlList = paths.map(
        (p) =>
          origin +
          p
            .split('/')
            .map((s) => encodeURIComponent(s))
            .join('/'),
      );
      let status: number | null = null;
      try {
        const res = await fetcher(INDEXNOW_ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            host: host.hostname,
            key: seo.indexNow.key,
            keyLocation: `${origin}/${seo.indexNow.key}.txt`,
            urlList,
          }),
        });
        status = res.status;
      } catch (e) {
        console.error('indexnow failed', siteId, (e as Error).message);
      }
      // 200/202 accepted; 4xx won't get better by retrying (bad key, foreign URLs): drop. 429/5xx/network: keep.
      const done = status !== null && status < 500 && status !== 429;
      if (done) await clear();
      if (status !== null && status >= 400) console.error('indexnow rejected', siteId, status);
      results.push({
        siteId,
        sent: done && status! < 300 ? paths.length : 0,
        dropped: done && status! >= 300 ? paths.length : 0,
        status,
      });
    }
  }
  return results;
}
