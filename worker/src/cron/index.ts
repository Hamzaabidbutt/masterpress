/**
 * Cron (ARCHITECTURE §1.5). Two triggers:
 *  - SCHEDULE_CRON (every 5 min): `tick` — a priority dispatcher. Every binding call and fetch is metered
 *    (cron/budget.ts) and each unit of work starts only if its worst-case cost still fits the tick budget,
 *    so a busy network can never push one invocation over the free plan's 50 D1 queries / 50 fetches /
 *    1,000 service calls. What doesn't fit simply waits for the next tick.
 *  - NIGHTLY_CRON: purge old trash, spam comments, 404 log, expired sessions/invites/throttle rows.
 * Cross-site reads use SYSTEM_SQL (the cron-only indexes); every write is re-scoped to one site.
 */

import { auditStatement } from '../auth/audit';
import { type BackupRow, STEP_COST, stepBackup } from '../core/backup';
import { checkDueLinks, type DueLink, LINKS_PER_PROBE, MAX_EXTERNAL_PER_TICK } from '../core/links';
import { batchWithBump } from '../core/publish-versions';
import { USAGE_KEEP_DAYS, usageStatement, utcDay } from '../core/usage';
import { scopesForPostChange } from '../core/versions';
import { appearanceDal } from '../db/dal/appearance';
import { postsDal } from '../db/dal/posts';
import { SYSTEM_SQL } from '../db/dal/system';
import { shardBinding, shardNames } from '../db/shards';
import type { Env } from '../env';
import { OAUTH_CLIENT_SQL } from '../oauth/clients';
import { oauthPruneStatements } from '../oauth/tokens';
import { enqueueRender, renderPostToStore } from '../public/invalidate';
import { flushIndexNow, INDEXNOW_SITE_COST, MAX_SITES_PER_TICK, SQL_INDEXNOW_SITES } from '../seo/indexnow';
import { BudgetExceeded, type Fetcher, Meter, meterEnv, meterFetch, RENDER_COST, type Usage } from './budget';

export { RENDER_COST };

export const MAX_PUBLISH_PER_TICK = 10;
/** Renders are a few ms of CPU each; the free plan allows ~10 ms per invocation. */
export const MAX_RENDERS_PER_TICK = 3;
export const TRASH_DAYS = 30;
export const NOT_FOUND_DAYS = 90;
const TRASH_PURGE_PER_RUN = 25;
const SESSION_IDLE_SEC = 7 * 86400;

/** One site's publish group: post_terms read, menu check, publish batch (+ bump), audit batch, + 1 per post (queue send or fallback insert). */
const publishCost = (posts: number): Usage => ({ d1: 5 + posts, fetch: 0, internal: 5 + posts });

export async function runCron(env: Env, cron: string, now: number) {
  if (cron === env.NIGHTLY_CRON) return nightly(env, now);
  return tick(env, now);
}

const shards = shardNames;

function groupBySite<T extends { siteId: number }>(rows: T[]): Map<number, T[]> {
  const m = new Map<number, T[]>();
  for (const r of rows) m.set(r.siteId, [...(m.get(r.siteId) ?? []), r]);
  return m;
}

interface Due {
  siteId: number;
  id: number;
  type: string;
}
interface Queued {
  siteId: number;
  task: string;
  attempts: number;
}
interface Probe {
  shard: string;
  indexNow: number[];
  due: Due[];
  renders: Queued[];
  backup: BackupRow | null;
  links: DueLink[];
}

export interface TickOptions {
  meter?: Meter;
  fetcher?: Fetcher;
  /** IndexNow POSTs only go out in production unless set. */
  sendIndexNow?: boolean;
}

export interface TickResult {
  published: number;
  rendered: number;
  indexNow: number;
  backupSteps: number;
  linksChecked: number;
  /** Tasks that had work but no budget left this tick. */
  deferred: string[];
  errors: string[];
  usage: Usage;
}

/**
 * The 5-minute tick, in priority order: publish due posts, flush IndexNow, drain the render fallback
 * queue, check due links, advance running backups. One batched probe per shard finds every kind of work, so an idle
 * tick costs one D1 query per shard.
 */
export async function tick(env: Env, now: number, opts: TickOptions = {}): Promise<TickResult> {
  const meter = opts.meter ?? new Meter();
  const m = meterEnv(env, meter);
  const out: TickResult = {
    published: 0,
    rendered: 0,
    indexNow: 0,
    backupSteps: 0,
    linksChecked: 0,
    deferred: [],
    errors: [],
    usage: meter.used,
  };
  const run = async (name: string, f: () => Promise<void>) => {
    try {
      await f();
    } catch (e) {
      // A budget overrun means a cost estimate is wrong: stop the tick, never the platform limit.
      if (e instanceof BudgetExceeded) out.deferred.push(name);
      else out.errors.push(`${name}: ${(e as Error).message}`);
      console.error('cron task failed', name, (e as Error).message);
    }
  };
  const defer = (name: string) => {
    if (!out.deferred.includes(name)) out.deferred.push(name);
    return false;
  };

  const probes: Probe[] = [];
  await run('probe', async () => {
    for (const shard of shards(m)) {
      if (!meter.fits({ d1: 1, internal: 1 })) return void defer('probe');
      const db = shardBinding(m, shard);
      const [inr, due, rq, bk, lk] = await db.batch([
        db.prepare(SQL_INDEXNOW_SITES).bind(MAX_SITES_PER_TICK),
        db.prepare(SYSTEM_SQL.dueScheduled).bind(now, MAX_PUBLISH_PER_TICK),
        db.prepare(SYSTEM_SQL.renderQueue).bind(MAX_RENDERS_PER_TICK),
        db.prepare(SYSTEM_SQL.runningBackup),
        db.prepare(SYSTEM_SQL.linksDue).bind(now, LINKS_PER_PROBE),
      ]);
      probes.push({
        shard,
        indexNow: ((inr?.results ?? []) as Array<{ siteId: number }>).map((r) => r.siteId),
        due: (due?.results ?? []) as unknown as Due[],
        renders: (rq?.results ?? []) as unknown as Queued[],
        backup: (bk?.results[0] as BackupRow | undefined) ?? null,
        links: (lk?.results ?? []) as unknown as DueLink[],
      });
    }
  });

  await run('publish', async () => {
    let left = MAX_PUBLISH_PER_TICK;
    for (const p of probes) {
      for (const [siteId, all] of groupBySite(p.due)) {
        const rows = all.slice(0, left);
        if (!rows.length) return;
        if (!meter.fits(publishCost(rows.length))) return void defer('publish');
        const flipped = await publishSite(m, p.shard, siteId, rows, now);
        left -= rows.length;
        out.published += flipped;
      }
    }
  });

  await run('indexnow', async () => {
    const sites = new Map(probes.map((p) => [p.shard, p.indexNow]));
    const res = await flushIndexNow(m, {
      fetcher: meterFetch(meter, opts.fetcher),
      send: opts.sendIndexNow,
      sites,
      more: () => meter.fits(INDEXNOW_SITE_COST) || defer('indexnow'),
    });
    out.indexNow = res.reduce((n, r) => n + r.sent, 0);
  });

  await run('render', async () => {
    // A publish this tick already spent CPU; keep one render so the fallback queue still moves.
    const limit = out.published ? 1 : MAX_RENDERS_PER_TICK;
    const queued = probes.flatMap((p) => p.renders.map((r) => ({ ...r, shard: p.shard })));
    out.rendered = await drainQueued(m, queued.slice(0, limit), meter, () => defer('render'));
  });

  await run('links', async () => {
    const fetcher = meterFetch(meter, opts.fetcher);
    let external = MAX_EXTERNAL_PER_TICK;
    for (const p of probes) {
      if (!p.links.length) continue;
      if (!meter.fits({ d1: 2, internal: 2 })) return void defer('links');
      const r = await checkDueLinks(shardBinding(m, p.shard), p.links, now, {
        fetcher,
        meter,
        maxExternal: external,
      });
      external -= p.links.filter((l) => !l.internal).length;
      out.linksChecked += r.checked;
      if (r.checked < p.links.length) defer('links');
    }
  });

  await run('backup', async () => {
    // Lowest priority: one step of each shard's oldest running backup (the admin page usually finishes it first).
    for (const p of probes) {
      if (!p.backup) continue;
      if (!meter.fits(STEP_COST)) return void defer('backup');
      if ((await stepBackup(m, p.shard, p.backup, now, meter)).advanced) out.backupSteps++;
    }
  });

  // One upsert records what this tick did (never per page view: the free plan allows 100k row writes a day).
  await run('usage', async () => {
    if (!meter.fits({ d1: 1, internal: 1 })) return;
    await usageStatement(m.DB, now, {
      'cron.ticks': 1,
      'cron.d1': meter.used.d1 + 1,
      'cron.fetch': meter.used.fetch,
      'cron.published': out.published,
      'cron.rendered': out.rendered,
      'cron.indexnow': out.indexNow,
      'cron.links': out.linksChecked,
      'cron.backup_steps': out.backupSteps,
      'cron.deferred': out.deferred.length,
    }).run();
  });

  return out;
}

/** Back-compat name for the 5-minute tick (tests, docs). */
export const publishScheduled = tick;

async function publishSite(env: Env, shard: string, siteId: number, rows: Due[], now: number) {
  const content = shardBinding(env, shard);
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
  // A menu skips items whose page is not published yet; menus are cached per render generation.
  const inMenu = await appearanceDal(content, siteId).anyInMenu(rows.map((r) => r.id));
  const { results } = await batchWithBump(
    env.DB,
    content,
    siteId,
    rows.flatMap((r) => p.publishDueStatements(r.id, now)),
    { scopes: [...scopes], generation: inMenu },
    now,
    shard === 'DB',
  );
  // Every 6th result is a post UPDATE; count the ones that actually flipped.
  const flipped = rows.filter((_, i) => (results[i * 6]?.meta.changes ?? 0) > 0);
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
  return flipped.length;
}

async function drainQueued(
  env: Env,
  rows: Array<Queued & { shard: string }>,
  meter: Meter | null,
  onDefer: () => void,
) {
  let done = 0;
  for (const r of rows) {
    if (
      meter &&
      !meter.fits({ ...RENDER_COST, d1: RENDER_COST.d1 + 1, internal: RENDER_COST.internal + 1 })
    ) {
      onDefer();
      break;
    }
    const content = shardBinding(env, r.shard);
    const id = /^post:(\d+)$/.exec(r.task)?.[1];
    let ok = true;
    try {
      if (id) await renderPostToStore(env, r.siteId, Number(id));
    } catch (e) {
      if (e instanceof BudgetExceeded) throw e;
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
  return done;
}

/** render_queue holds renders the queue couldn't take (free-plan Queues budget, outages). */
export async function drainRenderQueue(env: Env, limit: number, meter: Meter | null = null) {
  const rows: Array<Queued & { shard: string }> = [];
  for (const shard of shards(env)) {
    if (rows.length >= limit) break;
    const { results } = await shardBinding(env, shard)
      .prepare(SYSTEM_SQL.renderQueue)
      .bind(limit - rows.length)
      .all<Queued>();
    rows.push(...results.map((r) => ({ ...r, shard })));
  }
  return drainQueued(env, rows, meter, () => {});
}

/**
 * Nightly maintenance. Per shard: one trash probe, one purge batch for every site's expired posts, one
 * 404-log prune and one comment purge for all its sites, so the D1 query count grows with shards (≤ 10), not with sites.
 */
export async function nightly(env: Env, now: number, opts: { meter?: Meter } = {}) {
  const meter = opts.meter ?? new Meter();
  const m = meterEnv(env, meter);
  let purged = 0;
  let notFound = 0;
  let comments = 0;
  const { results: siteRows } = await m.DB.prepare('SELECT id, shard FROM sites').all<{
    id: number;
    shard: string;
  }>();
  for (const shard of shards(m)) {
    if (!meter.fits({ d1: 4, internal: 4 })) break;
    const content = shardBinding(m, shard);
    const { results: old } = await content
      .prepare(SYSTEM_SQL.expiredTrash)
      .bind(now - TRASH_DAYS * 86400, TRASH_PURGE_PER_RUN)
      .all<{ siteId: number; id: number; parentId: number | null }>();
    const destroy = [...groupBySite(old)].flatMap(([siteId, rows]) => {
      const p = postsDal(content, siteId);
      return rows.flatMap((r) => p.destroyStatements(r));
    });
    if (destroy.length) {
      await content.batch(destroy);
      purged += old.length;
    }
    // 404 log: entries not seen for 90 days go, per site on the site-first nf_recent index.
    const ids = siteRows.filter((s) => s.shard === shard).map((s) => s.id);
    if (ids.length) {
      try {
        const r = await content
          .prepare(
            'DELETE FROM not_found_log WHERE site_id IN (SELECT value FROM json_each(?)) AND last_seen < ?',
          )
          .bind(JSON.stringify(ids), now - NOT_FOUND_DAYS * 86400)
          .run();
        notFound += r.meta.changes;
      } catch (e) {
        console.error('404 prune failed', shard, (e as Error).message);
      }
      // Spam and trashed comments, after the same time as trashed posts (index comments_queue).
      try {
        const r = await content
          .prepare(
            `DELETE FROM comments WHERE site_id IN (SELECT value FROM json_each(?))
               AND status IN ('spam', 'trash') AND created_at < ?`,
          )
          .bind(JSON.stringify(ids), now - TRASH_DAYS * 86400)
          .run();
        comments += r.meta.changes;
      } catch (e) {
        console.error('comment purge failed', shard, (e as Error).message);
      }
    }
  }
  const [sessions, invites, throttle, , , , , oauthClients] = await m.DB.batch([
    m.DB.prepare('DELETE FROM sessions WHERE expires_at < ?1 OR last_seen_at < ?2').bind(
      now,
      now - SESSION_IDLE_SEC,
    ),
    m.DB.prepare('DELETE FROM invites WHERE expires_at < ?').bind(now - 7 * 86400),
    // Throttle windows are ≤ 1 h; burned WebAuthn challenges ("chal:") are only needed for their 5-minute life.
    m.DB.prepare(
      "DELETE FROM auth_throttle WHERE window_start < ?1 OR (key >= 'chal:' AND key < 'chal;' AND window_start < ?2)",
    ).bind(now - 86400, now - 600),
    m.DB.prepare('DELETE FROM usage_daily WHERE day < ?').bind(utcDay(now - USAGE_KEEP_DAYS * 86400)),
    // OAuth (AI apps): expired codes and tokens, old revoked grants, registrations nobody approved.
    ...oauthPruneStatements(m.DB, now),
    m.DB.prepare(OAUTH_CLIENT_SQL.pruneUnused).bind(now - 7 * 86400, now - 7 * 86400),
    usageStatement(m.DB, now, { 'nightly.runs': 1 }),
  ]);
  return {
    purged,
    notFound,
    comments,
    sessions: sessions?.meta.changes ?? 0,
    invites: invites?.meta.changes ?? 0,
    throttle: throttle?.meta.changes ?? 0,
    oauthClients: oauthClients?.meta.changes ?? 0,
    usage: meter.used,
  };
}
