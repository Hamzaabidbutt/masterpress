/**
 * Publish-side invalidation (ARCHITECTURE §1.4): a changed post's stored page is deleted (R2 deletes
 * are free) so the next visitor never gets the old copy from R2, and a render is queued to warm it.
 * Edge copies elsewhere go stale through the version bump the save already made.
 */
import { type SiteConfig, SQL_SITE_BY_ID } from '../core/site';
import type { Env } from '../env';
import { htmlKey } from './http';

export async function dropStored(
  env: Pick<Env, 'STORE'>,
  siteId: number,
  paths: Array<string | null | undefined>,
) {
  const keys = [...new Set(paths.filter((p): p is string => !!p))].map((p) => htmlKey(siteId, p));
  if (keys.length) await env.STORE.delete(keys);
}

/** Queue a render; if the queue is unavailable (or over its free daily budget) the cron drains render_queue. */
export async function enqueueRender(
  env: Pick<Env, 'FANOUT' | 'DB'>,
  db: D1Database | D1DatabaseSession,
  siteId: number,
  postId: number,
  now: number,
) {
  try {
    await env.FANOUT.send({ kind: 'render-post', siteId, postId });
  } catch {
    await db
      .prepare(
        `INSERT INTO render_queue (site_id, task, enqueued_at) VALUES (?, ?, ?)
         ON CONFLICT (site_id, task) DO UPDATE SET enqueued_at = excluded.enqueued_at`,
      )
      .bind(siteId, `post:${postId}`, now)
      .run();
  }
}

/** Render a published post into R2 (queue consumer / cron). Returns false when there's nothing to render. */
export async function renderPostToStore(env: Env, siteId: number, postId: number): Promise<boolean> {
  const site = await env.DB.prepare(SQL_SITE_BY_ID).bind(siteId).first<SiteConfig>();
  if (!site || site.status === 'archived') return false;
  const db =
    site.shard === 'DB' ? env.DB : ((env as unknown as Record<string, D1Database>)[site.shard] ?? env.DB);
  const row = await db
    .prepare("SELECT path FROM posts WHERE site_id = ? AND id = ? AND status = 'published'")
    .bind(siteId, postId)
    .first<{ path: string | null }>();
  if (!row?.path) return false;
  const { renderPath } = await import('./render');
  const origin = site.primaryHost ? `https://${site.primaryHost}` : '';
  const out = await renderPath(env, site, origin, row.path, null);
  if (out.kind !== 'page' || out.status !== 200 || !out.storable) return false;
  await env.STORE.put(htmlKey(siteId, row.path), out.html, {
    httpMetadata: { contentType: 'text/html; charset=utf-8' },
    customMetadata: {
      cv: String(out.stamp.cv),
      gen: String(out.stamp.gen),
      deps: JSON.stringify(out.stamp.deps),
      etag: out.etag,
      csp: out.csp,
    },
  });
  return true;
}
