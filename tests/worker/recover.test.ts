/**
 * Recovery after a D1 Time Travel restore (`pnpm recover`, docs/OPERATIONS.md).
 *
 * A restore puts the database back, version counters included, but not the edge cache, the R2 copies,
 * KV or what each isolate remembers. The test simulates a restore on a real D1, shows that pages made
 * after the restore point would keep being served, then runs the same statements as `pnpm recover`
 * and checks that the site matches the restored database and later publishes still show up.
 */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  RECOVER_DOMAINS_SQL,
  RECOVER_SITE_COLUMNS,
  RECOVER_SITES_SQL,
  type RecoverSiteRow,
  recoverBumpSql,
  recoverKvPlan,
} from '../../scripts/lib/recover-sql';
import { hostCache, publishSiteConfig, SITE_COLUMNS } from '../../worker/src/core/site';
import { versionStore } from '../../worker/src/core/version-store';
import { parseVersionsRow } from '../../worker/src/core/versions';
import worker from '../../worker/src/index';
import { signUp } from './users';

type Client = Awaited<ReturnType<typeof signUp>>['client'];
let root: Client;
let siteId: number;
const HOST = 'restore.test';
const EXTRA = 'extra.restore.test';

async function get(path: string, host = HOST) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://${host}${path}`, { redirect: 'manual' }) as Request<
      unknown,
      IncomingRequestCfProperties
    >,
    env,
    ctx,
  );
  const body = await res.text();
  await waitOnExecutionContext(ctx);
  return { status: res.status, body, state: res.headers.get('x-mp-cache') };
}

/** Two visits: the first may serve a stale copy and refresh it in the background. */
async function settled(path: string) {
  await get(path);
  return get(path);
}

async function publish(title: string) {
  const r = await root.json<{ post: { id: number } }>('POST', '/api/v1/site/posts', {
    type: 'post',
    title,
    status: 'published',
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: title }] }] },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.post.id;
}

const COUNTERS =
  'SELECT content_version cv, listing_versions lv, render_generation gen, config_version cfg FROM sites WHERE id = ?';
const d1Versions = async () =>
  parseVersionsRow(
    (await env.DB.prepare(COUNTERS)
      .bind(siteId)
      .first<{ cv: number; lv: string; gen: number; cfg: number }>())!,
  );
/** What every isolate's 30-second background check does. */
const isolateRefresh = async () => versionStore.observe(siteId, await d1Versions());

async function kvKeys() {
  const keys: string[] = [];
  for (const prefix of ['host:', 'site:']) {
    for (const k of (await env.CONFIG.list({ prefix })).keys) keys.push(k.name);
  }
  return keys;
}

/** Exactly what `pnpm recover` sends through wrangler. */
async function recover() {
  await env.DB.prepare(recoverBumpSql(Date.now())).run();
  const sites = (await env.DB.prepare(RECOVER_SITES_SQL).all<RecoverSiteRow>()).results;
  const domains = (await env.DB.prepare(RECOVER_DOMAINS_SQL).all<{ hostname: string; siteId: number }>())
    .results;
  const plan = recoverKvPlan(sites, domains, await kvKeys());
  for (const p of plan.put) await env.CONFIG.put(p.key, p.value);
  for (const k of plan.delete) await env.CONFIG.delete(k);
  hostCache.clear(); // isolates forget hosts within 60 s on their own
  return plan;
}

beforeAll(async () => {
  root = (await signUp({ email: 'root-recover@example.com', isSuperadmin: true })).client;
  const s = await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
    name: 'Restore Blog',
    handle: 'restore',
    primaryHostname: HOST,
  });
  siteId = s.body.site.id;
  root.site = siteId;
});

describe('recovery after a D1 Time Travel restore', () => {
  it('serves the restored database again, and later publishes still appear', async () => {
    await publish('Kept post');
    expect((await settled('/')).body).toContain('Kept post');

    // ── the restore point ──
    const snapshot = await env.DB.prepare(
      'SELECT content_version, listing_versions, render_generation, config_version FROM sites WHERE id = ?',
    )
      .bind(siteId)
      .first<Record<string, number | string>>();

    // Work done after it, which the restore will undo.
    const lost = await publish('Lost post');
    const d = await root.json('POST', `/api/v1/network/sites/${siteId}/domains`, { hostname: EXTRA });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    for (let i = 0; i < 3; i++) await publish(`Churn ${i}`); // push the listing counters well ahead
    expect((await settled('/')).body).toContain('Lost post');
    expect((await get('/', EXTRA)).status).toBe(301); // routed: redirects to the primary host
    await isolateRefresh();

    // ── `wrangler d1 time-travel restore` (simulated): rows and counters go back ──
    await env.DB.prepare(
      "UPDATE posts SET status = 'draft' WHERE site_id = ? AND (id = ? OR title LIKE 'Churn %')",
    )
      .bind(siteId, lost)
      .run();
    await env.DB.prepare('DELETE FROM domains WHERE hostname = ?').bind(EXTRA).run();
    await env.DB.prepare(
      'UPDATE sites SET content_version = ?, listing_versions = ?, render_generation = ?, config_version = ? WHERE id = ?',
    )
      .bind(
        snapshot!.content_version,
        snapshot!.listing_versions,
        snapshot!.render_generation,
        snapshot!.config_version,
        siteId,
      )
      .run();
    await isolateRefresh();

    // Without recovery, the copies made after the restore point still look fresh.
    expect((await settled('/')).body).toContain('Lost post');
    expect((await get('/', EXTRA)).status).toBe(301); // KV still routes the removed domain

    // ── pnpm recover ──
    const plan = await recover();
    expect(plan.delete).toContain(`host:${EXTRA}`);
    await isolateRefresh();

    const home = await settled('/');
    expect(home.body).toContain('Kept post');
    expect(home.body).not.toContain('Lost post');
    expect(home.body).not.toContain('Churn');
    expect((await get('/', EXTRA)).status).toBe(404);

    // Counters now start from the restored listing versions; a new publish must still reach the
    // home page, which only happens if isolates dropped the counters they saw before the restore.
    await publish('After recovery');
    await isolateRefresh();
    const later = await settled('/');
    expect(later.body).toContain('After recovery');
    expect(later.state).toBe('HIT');
  });

  it('writes the same KV values as the admin does, and running it twice changes nothing more', async () => {
    expect(RECOVER_SITE_COLUMNS).toBe(SITE_COLUMNS);
    const before = await env.CONFIG.get(`host:${HOST}`);
    await publishSiteConfig(env, siteId);
    expect(await env.CONFIG.get(`host:${HOST}`)).toBe(before);
    expect(await env.CONFIG.get(`site:${siteId}`)).toBe(before);

    const again = await recover();
    expect(again.delete).toEqual([]);
    expect(await env.CONFIG.get(`host:${HOST}`)).toBe(before);
    expect((await settled('/')).body).toContain('After recovery');
  });

  it('the clock-based jump stays above anything the free plan could have issued', () => {
    // 7 days of Time Travel × 100k D1 writes a day is far below 7 days in milliseconds.
    const now = Date.UTC(2026, 11, 12);
    const weekAgo = now - 7 * 86_400_000;
    expect(weekAgo + 7 * 100_000).toBeLessThan(now);
    expect(recoverBumpSql(now)).toContain(`max(render_generation + 1, ${now})`);
    expect(() => recoverBumpSql(Number.NaN)).toThrow();
    expect(() => recoverBumpSql(1.5)).toThrow();
  });
});
