/**
 * Cron/queue invocations must stay inside the Workers Free per-invocation limits however much work is
 * waiting: 50 D1 queries (a batch is one), 50 external fetches, 1,000 calls to Cloudflare services.
 * The meter counts real binding calls, so these tests load the network and read the actual totals.
 */

import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { hostCache } from '../../worker/src/core/site';
import { versionStore } from '../../worker/src/core/version-store';
import { nightly, RENDER_COST, TRASH_DAYS, tick } from '../../worker/src/cron';
import { BudgetExceeded, Meter, meterEnv, PLATFORM_LIMITS, TICK_LIMITS } from '../../worker/src/cron/budget';
import worker from '../../worker/src/index';
import { renderPostToStore } from '../../worker/src/public/invalidate';
import { clearThemeCache } from '../../worker/src/public/theme-data';
import { count } from './helpers';
import { signUp } from './users';

type Client = Awaited<ReturnType<typeof signUp>>['client'];
let root: Client;
const sites: number[] = [];
const now = () => Math.floor(Date.now() / 1000);
const doc = (t: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }],
});

const within = (used: { d1: number; fetch: number; internal: number }, limits = TICK_LIMITS) => {
  expect(used.d1).toBeLessThanOrEqual(limits.d1);
  expect(used.fetch).toBeLessThanOrEqual(limits.fetch);
  expect(used.internal).toBeLessThanOrEqual(limits.internal);
};

/** Every content shard the free plan allows (DB + DB_2..DB_10), all pointing at the test database. */
const tenShards = (e: typeof env) =>
  Object.fromEntries([['DB', e.DB], ...Array.from({ length: 9 }, (_, i) => [`DB_${i + 2}`, e.DB])]);

/** The Queues free allowance is used up: every render falls back to a D1 insert (the costlier path). */
const queueRefusing = (e: typeof env) =>
  ({ ...e, FANOUT: { send: () => Promise.reject(new Error('daily limit')) } }) as unknown as typeof env;

async function post(siteId: number, title: string, extra: Record<string, unknown> = {}) {
  root.site = siteId;
  const res = await root.json<{ post: { id: number; path: string } }>('POST', '/api/v1/site/posts', {
    title,
    content: doc(`${title} body`),
    ...extra,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.post;
}

beforeAll(async () => {
  root = (await signUp({ email: 'root-budget@example.com', isSuperadmin: true })).client;
  for (let i = 0; i < 12; i++) {
    const res = await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
      name: `Budget ${i}`,
      handle: `budget-${i}`,
    });
    expect(res.status).toBe(201);
    const id = res.body.site.id;
    sites.push(id);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO domains (site_id, hostname, is_primary, status, created_at) VALUES (?, ?, 1, 'active', 0)",
      ).bind(id, `budget-${i}.test`),
      env.DB.prepare(
        "INSERT INTO settings (site_id, key, value, updated_at) VALUES (?, 'seo', ?, 0) ON CONFLICT (site_id, key) DO UPDATE SET value = excluded.value",
      ).bind(
        id,
        JSON.stringify({
          indexNow: { enabled: true, key: `${'a'.repeat(30)}${String(i).padStart(2, '0')}` },
        }),
      ),
    ]);
  }
});

describe('meter', () => {
  it('counts statements, batches (one query each), sessions and service calls', async () => {
    const meter = new Meter();
    const m = meterEnv(env, meter);
    await m.DB.prepare('SELECT 1').first();
    await m.DB.prepare('SELECT ?').bind(1).all();
    await m.DB.batch([
      m.DB.prepare('SELECT 1'),
      m.DB.prepare('SELECT ?').bind(2),
      env.DB.prepare('SELECT 3'),
    ]);
    const s = m.DB.withSession('first-primary');
    await s.prepare('SELECT 1').raw();
    await m.CONFIG.get('nothing');
    await m.STORE.head('nothing');
    expect(meter.used).toEqual({ d1: 4, fetch: 0, internal: 6 });
    // Preparing and binding cost nothing; only executing does.
    m.DB.prepare('SELECT 1').bind();
    expect(meter.used.d1).toBe(4);
  });

  it('refuses the call that would cross a platform limit', async () => {
    const meter = new Meter();
    const m = meterEnv(env, meter);
    for (let i = 0; i < PLATFORM_LIMITS.d1; i++) await m.DB.prepare('SELECT 1').first();
    await expect(m.DB.prepare('SELECT 1').first()).rejects.toBeInstanceOf(BudgetExceeded);
    expect(meter.used.d1).toBe(PLATFORM_LIMITS.d1);
  });
});

describe('render cost', () => {
  it('a full post render stays within RENDER_COST', async () => {
    const siteId = sites[0]!;
    root.site = siteId;
    const cat = (
      await root.json<{ term: { id: number } }>('POST', '/api/v1/site/terms', {
        taxonomy: 'category',
        name: 'Budgeting',
      })
    ).body.term.id;
    for (let i = 0; i < 6; i++) await post(siteId, `Filler ${i}`, { status: 'published', termIds: [cat] });
    const p = await post(siteId, 'Measured Render', { status: 'published', termIds: [cat] });
    const page = await post(siteId, 'Measured Page', { type: 'page', status: 'published' });
    for (const [id, cold] of [
      [p.id, true],
      [p.id, false],
      [page.id, true],
    ] as const) {
      // Cold isolate: nothing cached (theme, host, version stamps), every loader reads D1.
      if (cold) {
        clearThemeCache();
        hostCache.clear();
        versionStore.clear();
      }
      const meter = new Meter();
      expect(await renderPostToStore(meterEnv(env, meter), siteId, id)).toBe(true);
      expect(meter.used.d1).toBeLessThanOrEqual(RENDER_COST.d1);
      expect(meter.used.internal).toBeLessThanOrEqual(RENDER_COST.internal);
      expect(meter.used.fetch).toBe(0);
    }
  });
});

describe('5-minute tick under load', () => {
  it('stays within budget, publishes in priority order and defers the rest', async () => {
    const at = now() + 3600;
    for (const s of sites)
      for (const n of [1, 2]) await post(s, `Due ${s}-${n}`, { status: 'scheduled', scheduledFor: at });
    // A backlog of fallback renders and IndexNow URLs on every site.
    const published = await env.DB.prepare(
      "SELECT site_id, id FROM posts WHERE status = 'published' AND site_id IN (SELECT value FROM json_each(?))",
    )
      .bind(JSON.stringify(sites))
      .all<{ site_id: number; id: number }>();
    await env.DB.batch(
      published.results.flatMap((r) => [
        env.DB.prepare(
          'INSERT OR IGNORE INTO render_queue (site_id, task, enqueued_at) VALUES (?, ?, 0)',
        ).bind(r.site_id, `post:${r.id}`),
        env.DB.prepare(
          'INSERT OR IGNORE INTO indexnow_queue (site_id, url, enqueued_at) VALUES (?, ?, 0)',
        ).bind(r.site_id, `/p-${r.id}`),
      ]),
    );
    const due = 2 * sites.length;
    const calls: string[] = [];
    const fetcher = async (u: string | URL | Request) => {
      calls.push(String(u));
      return new Response(null, { status: 202 });
    };
    const load = queueRefusing(env);

    let publishedTotal = 0;
    for (let t = 0; t < 6 && publishedTotal < due; t++) {
      const meter = new Meter();
      const out = await tick(load, at + 1, { meter, fetcher, sendIndexNow: true });
      within(out.usage);
      expect(out.errors).toEqual([]);
      expect(out.published).toBeLessThanOrEqual(10);
      if (t === 0) {
        expect(out.published).toBeGreaterThan(0);
        expect(out.indexNow).toBeGreaterThan(0);
      }
      publishedTotal += out.published;
    }
    expect(publishedTotal).toBe(due);
    expect(
      await count(
        "SELECT COUNT(*) n FROM posts WHERE status = 'scheduled' AND site_id IN (SELECT value FROM json_each(?))",
        JSON.stringify(sites),
      ),
    ).toBe(0);
    // Each IndexNow POST went through the metered fetcher (≤ MAX_SITES_PER_TICK per tick).
    expect(calls.length).toBeGreaterThan(0);
  });

  it('ten shards of work still fit: one probe query per shard, then budget-gated tasks', async () => {
    const at = now() + 7200;
    for (const s of sites.slice(0, 6)) await post(s, `Late ${s}`, { status: 'scheduled', scheduledFor: at });
    const meter = new Meter();
    const out = await tick({ ...queueRefusing(env), ...tenShards(env) } as typeof env, at + 1, {
      meter,
      fetcher: async () => new Response(null, { status: 202 }),
      sendIndexNow: true,
    });
    within(out.usage);
    expect(out.errors).toEqual([]);
    // Six sites are due; what the budget cannot take this tick is published by the next one.
    expect(out.published).toBeGreaterThanOrEqual(5);
  });

  it('a tick with nothing to do costs one query per shard, plus its usage record', async () => {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM render_queue'),
      env.DB.prepare('DELETE FROM indexnow_queue'),
    ]);
    const meter = new Meter();
    const out = await tick({ ...env, ...tenShards(env) } as typeof env, now() - 86400 * 365, { meter });
    expect(out).toMatchObject({ published: 0, rendered: 0, indexNow: 0, deferred: [] });
    expect(meter.used).toEqual({ d1: 11, fetch: 0, internal: 11 });
  });
});

describe('queue consumer', () => {
  it('renders while a render fits the budget and retries the rest', async () => {
    const siteId = sites[1]!;
    const posts = [];
    for (let i = 0; i < 10; i++) posts.push(await post(siteId, `Queued ${i}`, { status: 'published' }));
    const acked: string[] = [];
    const msg = (body: unknown, id: string) => ({
      id,
      body,
      timestamp: new Date(),
      attempts: 1,
      ack: () => acked.push(id),
      retry: () => acked.push(`retry:${id}`),
    });
    const ctx = createExecutionContext();
    await worker.queue!(
      {
        queue: 'masterpress-fanout',
        messages: posts.map((p, i) => msg({ kind: 'render-post', siteId, postId: p.id }, String(i))),
        ackAll() {},
        retryAll() {},
      } as unknown as MessageBatch<never>,
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    const done = acked.filter((a) => !a.startsWith('retry:'));
    // At least floor(40 / RENDER_COST.d1) renders per invocation; whatever might not fit is retried, not lost.
    expect(done.length).toBeGreaterThanOrEqual(Math.floor(TICK_LIMITS.d1 / RENDER_COST.d1));
    expect(done.length).toBeLessThan(posts.length);
    expect(acked).toHaveLength(posts.length);
    expect(acked.slice(done.length).every((a) => a.startsWith('retry:'))).toBe(true);
  });
});

describe('nightly under load', () => {
  it('purges, prunes 404s and cleans sessions in a bounded number of queries', async () => {
    const t = now();
    for (const s of sites) {
      const p = await post(s, `Old ${s}`, { status: 'published' });
      await env.DB.batch([
        env.DB.prepare("UPDATE posts SET status = 'trash', trashed_at = ? WHERE site_id = ? AND id = ?").bind(
          t - (TRASH_DAYS + 1) * 86400,
          s,
          p.id,
        ),
        env.DB.prepare(
          'INSERT INTO not_found_log (site_id, path, hits, first_seen, last_seen) VALUES (?, ?, 1, 0, 0)',
        ).bind(s, `/gone-${s}`),
      ]);
    }
    const meter = new Meter();
    const out = await nightly({ ...env, ...tenShards(env) } as typeof env, t, { meter });
    within(out.usage);
    expect(out.purged).toBeGreaterThanOrEqual(sites.length);
    expect(out.notFound).toBeGreaterThanOrEqual(sites.length);
    expect(
      await count(
        "SELECT COUNT(*) n FROM posts WHERE status = 'trash' AND site_id IN (SELECT value FROM json_each(?))",
        JSON.stringify(sites),
      ),
    ).toBe(0);
    // DB + 10 shards × (trash probe, purge batch, 404 prune) + session cleanup — independent of site count.
    expect(out.usage.d1).toBeLessThanOrEqual(2 + 3 * 10);
  });
});
