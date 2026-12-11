/**
 * Usage against the Workers Free plan.
 *
 * Two sources:
 *  - Self-measured (always): background work per day in `usage_daily` (one upsert per cron tick / queue
 *    batch, never per page view), and D1 database sizes from the `meta.size_after` of a trivial query.
 *  - Cloudflare's GraphQL Analytics API (optional): requests, CPU, D1 rows, R2 operations/storage and KV
 *    operations for the whole account today. Needs `wrangler secret put CF_API_TOKEN` (permission
 *    "Account Analytics: Read") and CF_ACCOUNT_ID; answers are cached for 5 minutes in the Cache API
 *    (free, no KV writes). Analytics are adaptive-sampled estimates, not billing figures.
 */
import type { Env } from '../env';

/** Workers Free plan allowances (developers.cloudflare.com/workers/platform/pricing, Dec 2026). */
export const FREE_LIMITS = {
  requestsPerDay: 100_000,
  d1RowsReadPerDay: 5_000_000,
  d1RowsWrittenPerDay: 100_000,
  d1StorageBytes: 5 * 1024 ** 3,
  d1DatabaseBytes: 500 * 1024 ** 2,
  kvReadsPerDay: 100_000,
  kvWritesPerDay: 1_000,
  r2StorageBytes: 10 * 1024 ** 3,
  r2ClassAPerMonth: 1_000_000,
  r2ClassBPerMonth: 10_000_000,
  cpuMsPerInvocation: 10,
} as const;

/** Metrics written by background work. */
export type UsageMetric =
  | 'cron.ticks'
  | 'cron.d1'
  | 'cron.fetch'
  | 'cron.published'
  | 'cron.rendered'
  | 'cron.indexnow'
  | 'cron.links'
  | 'cron.backup_steps'
  | 'cron.deferred'
  | 'queue.batches'
  | 'queue.renders'
  | 'nightly.runs';

export const USAGE_KEEP_DAYS = 90;

export const utcDay = (now: number) => new Date(now * 1000).toISOString().slice(0, 10);

/** One statement adding every non-zero metric to today's row (ON CONFLICT … value + excluded.value). */
export function usageStatement(db: D1Database, now: number, metrics: Partial<Record<UsageMetric, number>>) {
  const entries = Object.fromEntries(Object.entries(metrics).filter(([, v]) => v && v > 0));
  return db
    .prepare(
      `INSERT INTO usage_daily (day, metric, value) SELECT ?1, key, value FROM json_each(?2) WHERE true
       ON CONFLICT (day, metric) DO UPDATE SET value = usage_daily.value + excluded.value`,
    )
    .bind(utcDay(now), JSON.stringify(entries));
}

export interface DayUsage {
  day: string;
  metrics: Record<string, number>;
}

export async function usageHistory(db: D1Database, now: number, days = 14): Promise<DayUsage[]> {
  const from = utcDay(now - (days - 1) * 86400);
  const { results } = await db
    .prepare('SELECT day, metric, value FROM usage_daily WHERE day >= ? ORDER BY day DESC')
    .bind(from)
    .all<{ day: string; metric: string; value: number }>();
  const by = new Map<string, Record<string, number>>();
  for (const r of results) by.set(r.day, { ...(by.get(r.day) ?? {}), [r.metric]: r.value });
  return [...by].map(([day, metrics]) => ({ day, metrics }));
}

/** Size of every bound D1 database (one trivial query each; D1 reports the size in its result meta). */
export async function databaseSizes(env: Env): Promise<Array<{ binding: string; bytes: number | null }>> {
  const names = ['DB', ...Object.keys(env).filter((k) => /^DB_\d+$/.test(k))];
  return Promise.all(
    names.map(async (binding) => {
      try {
        const r = await (env as unknown as Record<string, D1Database>)[binding]!.prepare('SELECT 1').run();
        const size = (r.meta as { size_after?: number }).size_after;
        return { binding, bytes: typeof size === 'number' ? size : null };
      } catch {
        return { binding, bytes: null };
      }
    }),
  );
}

// ── Cloudflare GraphQL Analytics ───────────────────────────────────────────────────────────

export const GRAPHQL_ENDPOINT = 'https://api.cloudflare.com/client/v4/graphql';

/** Today (UTC) for the account: one request, every dataset. Field names per developers.cloudflare.com. */
export const ANALYTICS_QUERY = `query Usage($account: string!, $start: Time!, $end: Time!, $day: Date!, $monthStart: Date!) {
  viewer { accounts(filter: { accountTag: $account }) {
    workers: workersInvocationsAdaptive(limit: 1, filter: { datetime_geq: $start, datetime_leq: $end }) {
      sum { requests errors subrequests }
      quantiles { cpuTimeP50 cpuTimeP99 }
    }
    d1: d1AnalyticsAdaptiveGroups(limit: 1, filter: { date_geq: $day, date_leq: $day }) {
      sum { readQueries writeQueries rowsRead rowsWritten }
    }
    d1Storage: d1StorageAdaptiveGroups(limit: 100, filter: { date_geq: $day, date_leq: $day }) {
      max { databaseSizeBytes }
      dimensions { databaseId }
    }
    kv: kvOperationsAdaptiveGroups(limit: 10, filter: { date_geq: $day, date_leq: $day }) {
      sum { requests }
      dimensions { actionType }
    }
    r2Ops: r2OperationsAdaptiveGroups(limit: 100, filter: { datetime_geq: $start, datetime_leq: $end }) {
      sum { requests }
      dimensions { actionType }
    }
    r2Month: r2OperationsAdaptiveGroups(limit: 100, filter: { date_geq: $monthStart, date_leq: $day }) {
      sum { requests }
      dimensions { actionType }
    }
    r2Storage: r2StorageAdaptiveGroups(limit: 100, filter: { datetime_geq: $start, datetime_leq: $end }) {
      max { payloadSize metadataSize objectCount }
      dimensions { bucketName }
    }
  } }
}`;

/** R2 Class A (mutating / listing) operations; everything else billable is Class B. Deletes are free. */
const R2_CLASS_A = new Set([
  'ListBuckets',
  'PutBucket',
  'ListObjects',
  'PutObject',
  'CopyObject',
  'CompleteMultipartUpload',
  'CreateMultipartUpload',
  'LifecycleStorageTierTransition',
  'ListMultipartUploads',
  'UploadPart',
  'UploadPartCopy',
  'ListParts',
  'PutBucketEncryption',
  'PutBucketCors',
  'PutBucketLifecycleConfiguration',
]);
const R2_FREE = new Set(['DeleteObject', 'DeleteBucket', 'AbortMultipartUpload']);

export interface CloudflareUsage {
  day: string;
  requests: number;
  errors: number;
  subrequests: number;
  cpuP50Ms: number | null;
  cpuP99Ms: number | null;
  d1: {
    rowsRead: number;
    rowsWritten: number;
    readQueries: number;
    writeQueries: number;
    storageBytes: number;
  };
  kv: { read: number; write: number; delete: number; list: number };
  r2: {
    classAToday: number;
    classBToday: number;
    classAMonth: number;
    classBMonth: number;
    storageBytes: number;
    objects: number;
  };
}

type Group = {
  sum?: Record<string, number>;
  max?: Record<string, number>;
  quantiles?: Record<string, number>;
  dimensions?: Record<string, string>;
};

function r2Classes(groups: Group[] = []) {
  let a = 0;
  let b = 0;
  for (const g of groups) {
    const t = g.dimensions?.actionType ?? '';
    const n = g.sum?.requests ?? 0;
    if (R2_FREE.has(t)) continue;
    if (R2_CLASS_A.has(t)) a += n;
    else b += n;
  }
  return { a, b };
}

export function parseAnalytics(day: string, body: unknown): CloudflareUsage {
  const acct = (body as { data?: { viewer?: { accounts?: Array<Record<string, Group[]>> } } }).data?.viewer
    ?.accounts?.[0];
  if (!acct) {
    const errs = (body as { errors?: Array<{ message: string }> }).errors;
    throw new Error(errs?.[0]?.message ?? 'No analytics for this account');
  }
  const w = acct.workers?.[0];
  const d1 = acct.d1?.[0]?.sum ?? {};
  const kv = Object.fromEntries(
    (acct.kv ?? []).map((g) => [g.dimensions?.actionType ?? '', g.sum?.requests ?? 0]),
  );
  const today = r2Classes(acct.r2Ops);
  const month = r2Classes(acct.r2Month);
  return {
    day,
    requests: w?.sum?.requests ?? 0,
    errors: w?.sum?.errors ?? 0,
    subrequests: w?.sum?.subrequests ?? 0,
    // The dataset reports CPU time in microseconds.
    cpuP50Ms: w?.quantiles?.cpuTimeP50 != null ? w.quantiles.cpuTimeP50 / 1000 : null,
    cpuP99Ms: w?.quantiles?.cpuTimeP99 != null ? w.quantiles.cpuTimeP99 / 1000 : null,
    d1: {
      rowsRead: d1.rowsRead ?? 0,
      rowsWritten: d1.rowsWritten ?? 0,
      readQueries: d1.readQueries ?? 0,
      writeQueries: d1.writeQueries ?? 0,
      storageBytes: (acct.d1Storage ?? []).reduce((n, g) => n + (g.max?.databaseSizeBytes ?? 0), 0),
    },
    kv: { read: kv.read ?? 0, write: kv.write ?? 0, delete: kv.delete ?? 0, list: kv.list ?? 0 },
    r2: {
      classAToday: today.a,
      classBToday: today.b,
      classAMonth: month.a,
      classBMonth: month.b,
      storageBytes: (acct.r2Storage ?? []).reduce(
        (n, g) => n + (g.max?.payloadSize ?? 0) + (g.max?.metadataSize ?? 0),
        0,
      ),
      objects: (acct.r2Storage ?? []).reduce((n, g) => n + (g.max?.objectCount ?? 0), 0),
    },
  };
}

export type AnalyticsResult =
  | { status: 'not-configured' }
  | { status: 'ok'; cached: boolean; usage: CloudflareUsage }
  | { status: 'error'; message: string };

const CACHE_TTL = 300;

/** Today's account usage from Cloudflare, cached for 5 minutes. Never throws. */
export async function cloudflareUsage(
  env: Env,
  now: number,
  opts: { fetcher?: (u: string, i: RequestInit) => Promise<Response>; cache?: Cache | null } = {},
): Promise<AnalyticsResult> {
  const token = env.CF_API_TOKEN;
  const account = env.CF_ACCOUNT_ID;
  if (!token || !account) return { status: 'not-configured' };
  if (!/^[0-9a-f]{32}$/.test(account))
    return { status: 'error', message: 'CF_ACCOUNT_ID must be a 32-character account ID' };
  const day = utcDay(now);
  const cache =
    opts.cache === undefined
      ? ((globalThis as { caches?: { default: Cache } }).caches?.default ?? null)
      : opts.cache;
  // The cache key names no secret: it's per account and minute bucket, on a host nobody serves.
  const key = new Request(`https://usage-cache.invalid/${account}/${day}/${Math.floor(now / CACHE_TTL)}`);
  try {
    const hit = await cache?.match(key);
    if (hit) return { status: 'ok', cached: true, usage: (await hit.json()) as CloudflareUsage };
  } catch {
    /* cache is best-effort */
  }
  const fetcher = opts.fetcher ?? ((u, i) => fetch(u, i));
  try {
    const res = await fetcher(GRAPHQL_ENDPOINT, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        query: ANALYTICS_QUERY,
        variables: {
          account,
          start: `${day}T00:00:00Z`,
          end: new Date(now * 1000).toISOString(),
          day,
          monthStart: `${day.slice(0, 8)}01`,
        },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401 || res.status === 403)
      return { status: 'error', message: 'The API token was refused (it needs Account Analytics: Read)' };
    if (!res.ok) return { status: 'error', message: `Cloudflare answered ${res.status}` };
    const usage = parseAnalytics(day, await res.json());
    try {
      await cache?.put(
        key,
        new Response(JSON.stringify(usage), { headers: { 'cache-control': `max-age=${CACHE_TTL}` } }),
      );
    } catch {
      /* best-effort */
    }
    return { status: 'ok', cached: false, usage };
  } catch (e) {
    return { status: 'error', message: (e as Error).message.slice(0, 200) };
  }
}
