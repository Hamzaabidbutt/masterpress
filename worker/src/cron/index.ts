/**
 * Cron (ARCHITECTURE §1.5). Two triggers:
 *  - SCHEDULE_CRON (every 5 min): publish due scheduled posts, at most MAX_PUBLISH_PER_TICK per tick.
 *  - NIGHTLY_CRON: purge old trash, expired sessions/invites/throttle rows.
 * Cross-site reads go through systemDal (the only code allowed to use the cron-only indexes); every
 * write is re-scoped to one site with postsDal(siteId).
 */
import { auditStatement } from '../auth/audit';
import { batchWithBump } from '../core/publish-versions';
import { scopesForPostChange } from '../core/versions';
import { openDb, shardBinding } from '../db/client';
import { postsDal } from '../db/dal/posts';
import { systemDal } from '../db/dal/system';
import type { Env } from '../env';
import { enqueueRender, renderPostToStore } from '../public/invalidate';
import { flushIndexNow } from '../seo/indexnow';

export const MAX_PUBLISH_PER_TICK = 10;
/** Fallback renders per tick when the queue was unavailable (each render is a few ms of CPU). */
export const MAX_RENDERS_PER_TICK = 3;
export const TRASH_DAYS = 30;
export const NOT_FOUND_DAYS = 90;
const TRASH_PURGE_PER_RUN = 25;
const SESSION_IDLE_SEC = 7 * 86400;

export async function runCron(env: Env, cron: string, now: number) {
  if (cron === env.NIGHTLY_CRON) return nightly(env, now);
  return publishScheduled(env, now);
}

/** Content shards bound to this Worker: DB plus any DB_n. */
function shards(env: Env): string[] {
  return ['DB', ...Object.keys(env).filter((k) => /^DB_\d+$/.test(k))];
}

function groupBySite<T extends { siteId: number }>(rows: T[]): Map<number, T[]> {
  const m = new Map<number, T[]>();
  for (const r of rows) m.set(r.siteId, [...(m.get(r.siteId) ?? []), r]);
  return m;
}

export async function publishScheduled(env: Env, now: number) {
  // IndexNow first: URLs queued by this tick's publishing go out on the next tick (≤ 5 minutes).
  const indexNow = (await flushIndexNow(env)).reduce((n, r) => n + r.sent, 0);
  let budget = MAX_PUBLISH_PER_TICK;
  let published = 0;
  for (const shard of shards(env)) {
    if (budget <= 0) break;
    const content = shardBinding(env, shard);
    const due = await systemDal(openDb(content, 'first-primary').db).dueScheduled(now, budget);
    budget -= due.length;
    for (const [siteId, rows] of groupBySite(due)) {
      const p = postsDal(content, siteId);
      const { results: links } = await content
        .prepare(
          'SELECT post_id AS postId, term_id AS termId FROM post_terms WHERE site_id = ? AND post_id IN (SELECT value FROM json_each(?))',
        )
        .bind(siteId, JSON.stringify(rows.map((r) => r.id)))
        .all<{ postId: number; termId: number }>();
      const scopes = new Set<string>();
      for (const r of rows) {
        const terms = links.filter((l) => l.postId === r.id).map((l) => l.termId);
        for (const s of scopesForPostChange(r.type, [], terms)) scopes.add(s);
      }
      const { results } = await batchWithBump(
        env.DB,
        content,
        siteId,
        rows.flatMap((r) => p.publishDueStatements(r.id, now)),
        { scopes: [...scopes] },
        now,
        shard === 'DB',
      );
      // Every 6th result is a post UPDATE; count the ones that actually flipped.
      const flipped = rows.filter((_, i) => (results[i * 6]?.meta.changes ?? 0) > 0);
      published += flipped.length;
      if (flipped.length) {
        await env.DB.batch(
          flipped.map((r) =>
            auditStatement(env.DB, {
              siteId,
              action: 'post.published',
              entityType: r.type,
              entityId: r.id,
              meta: { by: 'schedule' },
            }),
          ),
        );
      }
      for (const r of flipped) await enqueueRender(env, content, siteId, r.id, now);
    }
  }
  const rendered = await drainRenderQueue(env, published ? 1 : MAX_RENDERS_PER_TICK);
  return { published, rendered, indexNow };
}

/** render_queue holds renders the queue couldn't take (free-plan Queues budget, outages). */
export async function drainRenderQueue(env: Env, limit: number) {
  let done = 0;
  for (const shard of shards(env)) {
    if (done >= limit) break;
    const content = shardBinding(env, shard);
    const { results } = await content
      .prepare('SELECT site_id AS siteId, task, attempts FROM render_queue ORDER BY enqueued_at LIMIT ?')
      .bind(limit - done)
      .all<{ siteId: number; task: string; attempts: number }>();
    for (const r of results) {
      const id = /^post:(\d+)$/.exec(r.task)?.[1];
      let ok = true;
      try {
        if (id) await renderPostToStore(env, r.siteId, Number(id));
      } catch (e) {
        ok = r.attempts >= 4; // give up after 5 attempts; the page still renders on the next visit
        console.error('render failed', r.siteId, r.task, (e as Error).message);
      }
      await content
        .prepare(
          ok
            ? 'DELETE FROM render_queue WHERE site_id = ? AND task = ?'
            : 'UPDATE render_queue SET attempts = attempts + 1 WHERE site_id = ? AND task = ?',
        )
        .bind(r.siteId, r.task)
        .run();
      done++;
    }
  }
  return done;
}

export async function nightly(env: Env, now: number) {
  let purged = 0;
  for (const shard of shards(env)) {
    const content = shardBinding(env, shard);
    const old = await systemDal(openDb(content, 'first-primary').db).expiredTrash(
      now - TRASH_DAYS * 86400,
      TRASH_PURGE_PER_RUN,
    );
    for (const [siteId, rows] of groupBySite(old)) {
      const p = postsDal(content, siteId);
      await content.batch(rows.flatMap((r) => p.destroyStatements(r)));
      purged += rows.length;
    }
  }
  // 404 log: entries not seen for 90 days go (per site, on the site-first nf_recent index).
  let notFound = 0;
  const { results: siteRows } = await env.DB.prepare('SELECT id, shard FROM sites').all<{
    id: number;
    shard: string;
  }>();
  for (const s of siteRows) {
    try {
      const r = await shardBinding(env, s.shard)
        .prepare('DELETE FROM not_found_log WHERE site_id = ? AND last_seen < ?')
        .bind(s.id, now - NOT_FOUND_DAYS * 86400)
        .run();
      notFound += r.meta.changes;
    } catch (e) {
      console.error('404 prune failed', s.id, (e as Error).message);
    }
  }
  const [sessions, invites, throttle] = await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?1 OR last_seen_at < ?2').bind(
      now,
      now - SESSION_IDLE_SEC,
    ),
    env.DB.prepare('DELETE FROM invites WHERE expires_at < ?').bind(now - 7 * 86400),
    // Throttle windows are ≤ 1 h; burned WebAuthn challenges ("chal:") are only needed for their 5-minute life.
    env.DB.prepare(
      "DELETE FROM auth_throttle WHERE window_start < ?1 OR (key >= 'chal:' AND key < 'chal;' AND window_start < ?2)",
    ).bind(now - 86400, now - 600),
  ]);
  return {
    purged,
    notFound,
    sessions: sessions?.meta.changes ?? 0,
    invites: invites?.meta.changes ?? 0,
    throttle: throttle?.meta.changes ?? 0,
  };
}
