import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  ANALYTICS_QUERY,
  cloudflareUsage,
  FREE_LIMITS,
  GRAPHQL_ENDPOINT,
  parseAnalytics,
  usageHistory,
  utcDay,
} from '../../worker/src/core/usage';
import { nightly, tick } from '../../worker/src/cron';
import type { Env } from '../../worker/src/env';
import { count } from './helpers';
import { signUp } from './users';

type Client = Awaited<ReturnType<typeof signUp>>['client'];
let root: Client;
let admin: Client;
let author: Client;
let siteId: number;
const now = () => Math.floor(Date.now() / 1000);
const ACCOUNT = '0123456789abcdef0123456789abcdef';

/** What Cloudflare answers for ANALYTICS_QUERY (shape per the GraphQL Analytics API docs). */
const SAMPLE = {
  data: {
    viewer: {
      accounts: [
        {
          workers: [
            {
              sum: { requests: 4321, errors: 3, subrequests: 120 },
              quantiles: { cpuTimeP50: 1800, cpuTimeP99: 7400 },
            },
          ],
          d1: [{ sum: { readQueries: 900, writeQueries: 40, rowsRead: 123456, rowsWritten: 789 } }],
          d1Storage: [
            { max: { databaseSizeBytes: 1_000_000 }, dimensions: { databaseId: 'a' } },
            { max: { databaseSizeBytes: 500_000 }, dimensions: { databaseId: 'b' } },
          ],
          kv: [
            { sum: { requests: 250 }, dimensions: { actionType: 'read' } },
            { sum: { requests: 2 }, dimensions: { actionType: 'write' } },
          ],
          r2Ops: [
            { sum: { requests: 10 }, dimensions: { actionType: 'PutObject' } },
            { sum: { requests: 70 }, dimensions: { actionType: 'GetObject' } },
            { sum: { requests: 5 }, dimensions: { actionType: 'DeleteObject' } },
            { sum: { requests: 1 }, dimensions: { actionType: 'ListObjects' } },
          ],
          r2Month: [
            { sum: { requests: 300 }, dimensions: { actionType: 'PutObject' } },
            { sum: { requests: 2000 }, dimensions: { actionType: 'HeadObject' } },
          ],
          r2Storage: [
            {
              max: { payloadSize: 2_000_000, metadataSize: 1000, objectCount: 40 },
              dimensions: { bucketName: 'store' },
            },
            {
              max: { payloadSize: 3_000_000, metadataSize: 2000, objectCount: 60 },
              dimensions: { bucketName: 'media' },
            },
          ],
        },
      ],
    },
  },
};

/** A Map-backed stand-in for caches.default. */
function memoryCache() {
  const m = new Map<string, string>();
  return {
    store: m,
    cache: {
      match: async (r: Request) => (m.has(r.url) ? new Response(m.get(r.url)) : undefined),
      put: async (r: Request, res: Response) => void m.set(r.url, await res.text()),
    } as unknown as Cache,
  };
}

beforeAll(async () => {
  root = (await signUp({ email: 'root-usage@example.com', isSuperadmin: true })).client;
  siteId = (
    await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
      name: 'Usage',
      handle: 'usage',
    })
  ).body.site.id;
  admin = (await signUp({ email: 'usage-admin@example.com', siteId, role: 'admin' })).client;
  admin.site = siteId;
  author = (await signUp({ email: 'usage-author@example.com', siteId, role: 'author' })).client;
  author.site = siteId;
});

describe('self-measured usage', () => {
  it('each tick adds one row-set to today, nightly counts itself and prunes old days', async () => {
    const t = now();
    const day = utcDay(t);
    const before = (await usageHistory(env.DB, t)).find((d) => d.day === day)?.metrics['cron.ticks'] ?? 0;
    await tick(env, t);
    await tick(env, t);
    const today = (await usageHistory(env.DB, t)).find((d) => d.day === day)!.metrics;
    expect(today['cron.ticks']).toBe(before + 2);
    expect(today['cron.d1']).toBeGreaterThanOrEqual(4);
    // Zero metrics are never written.
    expect(await count('SELECT COUNT(*) n FROM usage_daily WHERE day = ? AND value = 0', day)).toBe(0);

    await env.DB.prepare(
      "INSERT INTO usage_daily (day, metric, value) VALUES ('2001-01-01', 'cron.ticks', 5)",
    ).run();
    await nightly(env, t);
    expect(await count("SELECT COUNT(*) n FROM usage_daily WHERE day = '2001-01-01'")).toBe(0);
    expect(
      (await usageHistory(env.DB, t)).find((d) => d.day === day)!.metrics['nightly.runs'],
    ).toBeGreaterThanOrEqual(1);
  });
});

describe('Cloudflare analytics', () => {
  it('parses every dataset: R2 classes, free deletes, CPU in ms, storage summed', () => {
    const u = parseAnalytics('2026-12-11', SAMPLE);
    expect(u).toMatchObject({
      requests: 4321,
      errors: 3,
      cpuP50Ms: 1.8,
      cpuP99Ms: 7.4,
      d1: { rowsRead: 123456, rowsWritten: 789, storageBytes: 1_500_000 },
      kv: { read: 250, write: 2, delete: 0, list: 0 },
      r2: {
        classAToday: 11,
        classBToday: 70,
        classAMonth: 300,
        classBMonth: 2000,
        storageBytes: 5_003_000,
        objects: 100,
      },
    });
    expect(() => parseAnalytics('x', { errors: [{ message: 'not authorized for that account' }] })).toThrow(
      'not authorized',
    );
  });

  it('is off without a token, asks once per 5 minutes with one, and explains refusals', async () => {
    expect(await cloudflareUsage(env, now())).toEqual({ status: 'not-configured' });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const ok = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Response.json(SAMPLE);
    };
    const withToken = { ...env, CF_API_TOKEN: 'test-token', CF_ACCOUNT_ID: ACCOUNT } as Env;
    const { cache, store } = memoryCache();
    const t = now();
    const first = await cloudflareUsage(withToken, t, { fetcher: ok, cache });
    expect(first).toMatchObject({ status: 'ok', cached: false, usage: { requests: 4321 } });
    const second = await cloudflareUsage(withToken, t + 10, { fetcher: ok, cache });
    expect(second).toMatchObject({ status: 'ok', cached: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(GRAPHQL_ENDPOINT);
    expect(new Headers(calls[0]!.init.headers).get('authorization')).toBe('Bearer test-token');
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.query).toBe(ANALYTICS_QUERY);
    expect(body.variables).toMatchObject({
      account: ACCOUNT,
      day: utcDay(t),
      start: `${utcDay(t)}T00:00:00Z`,
    });
    // The token never ends up in the cache key.
    expect([...store.keys()].join()).not.toContain('test-token');

    const refused = await cloudflareUsage(withToken, t + 9999, {
      fetcher: async () => new Response('{}', { status: 403 }),
      cache: null,
    });
    expect(refused).toEqual({ status: 'error', message: expect.stringContaining('Account Analytics: Read') });
    expect(
      await cloudflareUsage({ ...withToken, CF_ACCOUNT_ID: 'nope' } as Env, t, { fetcher: ok, cache: null }),
    ).toMatchObject({ status: 'error' });
  });
});

describe('usage API', () => {
  it('superadmins see the account against the free plan', async () => {
    const r = await root.json<{
      limits: typeof FREE_LIMITS;
      history: Array<{ day: string }>;
      databases: Array<{ binding: string; bytes: number | null }>;
      cloudflare: { status: string };
    }>('GET', '/api/v1/network/usage');
    expect(r.status).toBe(200);
    expect(r.body.limits).toEqual(FREE_LIMITS);
    expect(r.body.cloudflare).toEqual({ status: 'not-configured' });
    expect(r.body.databases[0]!.binding).toBe('DB');
    expect(r.body.databases[0]!.bytes).toBeGreaterThan(0);
    expect(r.body.history.length).toBeGreaterThan(0);
  });

  it('site admins see their site only; account figures stay with superadmins', async () => {
    expect((await admin.json('GET', '/api/v1/network/usage')).status).toBe(403);
    const r = await admin.json<{ posts: number; media: { count: number }; links: { total: number } }>(
      'GET',
      '/api/v1/site/usage',
    );
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      posts: 0,
      media: { count: 0, bytes: 0 },
      backups: { count: 0 },
      links: { total: 0 },
    });
    expect((await author.json('GET', '/api/v1/site/usage')).status).toBe(403);
  });
});
