/**
 * 404 monitor and redirect hit counter (ARCHITECTURE §6.4): no write per request. Each isolate
 * counts in memory and flushes at most once per minute in `waitUntil`, as one D1 batch of upserts
 * (`hits = hits + n`), with hard caps on paths kept, statements per flush and writes per day.
 */

import { redirectRuntimeDal } from '../db/dal/seo';
import type { Env } from '../env';

export const FLUSH_INTERVAL_MS = 60_000;
/** Statements per flush (well under the 50-queries-per-invocation limit, leaving room for the page). */
export const MAX_STATEMENTS_PER_FLUSH = 30;
/** Paths remembered per site between flushes; new paths beyond this are dropped until the next flush. */
const MAX_PATHS_PER_SITE = 200;
/** Writes per isolate per UTC day. */
export const DAILY_WRITE_CAP = 1_500;
const MAX_PATH = 300;

interface Pending {
  shard: string;
  notFound: Map<string, { n: number; ref: string | null; at: number }>;
  redirects: Map<number, { n: number; at: number }>;
}

type Db = D1Database;
export type ShardResolver = (env: Env, shard: string) => Db;

const defaultResolver: ShardResolver = (env, shard) =>
  shard === 'DB' ? env.DB : ((env as unknown as Record<string, Db>)[shard] ?? env.DB);

export class HitMonitor {
  private sites = new Map<number, Pending>();
  private lastFlush = 0;
  private day = '';
  private writesToday = 0;
  private flushing = false;

  constructor(private readonly resolve: ShardResolver = defaultResolver) {}

  private pending(siteId: number, shard: string): Pending {
    let p = this.sites.get(siteId);
    if (!p) {
      p = { shard, notFound: new Map(), redirects: new Map() };
      this.sites.set(siteId, p);
    }
    return p;
  }

  record404(siteId: number, shard: string, path: string, referrer: string | null, now: number): void {
    if (path.length > MAX_PATH || path.startsWith('/_mp/')) return;
    const p = this.pending(siteId, shard);
    const e = p.notFound.get(path);
    if (e) {
      e.n++;
      e.at = now;
      if (referrer) e.ref = referrer;
    } else if (p.notFound.size < MAX_PATHS_PER_SITE) {
      p.notFound.set(path, { n: 1, ref: referrer, at: now });
    }
  }

  recordRedirect(siteId: number, shard: string, id: number, now: number): void {
    const p = this.pending(siteId, shard);
    const e = p.redirects.get(id);
    if (e) {
      e.n++;
      e.at = now;
    } else if (p.redirects.size < MAX_PATHS_PER_SITE) p.redirects.set(id, { n: 1, at: now });
  }

  /** Schedules a flush when the interval has passed and something is pending. */
  maybeFlush(env: Env, waitUntil: (p: Promise<unknown>) => void, nowMs = Date.now()): void {
    if (this.flushing || nowMs - this.lastFlush < FLUSH_INTERVAL_MS || !this.sites.size) return;
    this.lastFlush = nowMs;
    waitUntil(
      this.flush(env, nowMs).catch((e) => console.error('hit monitor flush failed', (e as Error).message)),
    );
  }

  /** Writes up to MAX_STATEMENTS_PER_FLUSH upserts, busiest paths first; the rest wait for the next flush. */
  async flush(env: Env, nowMs = Date.now()): Promise<number> {
    const day = new Date(nowMs).toISOString().slice(0, 10);
    if (day !== this.day) {
      this.day = day;
      this.writesToday = 0;
    }
    const budget = Math.min(MAX_STATEMENTS_PER_FLUSH, DAILY_WRITE_CAP - this.writesToday);
    if (budget <= 0) {
      this.sites.clear(); // over the daily cap: drop counts rather than grow without bound
      return 0;
    }
    this.flushing = true;
    try {
      const byDb = new Map<Db, D1PreparedStatement[]>();
      let used = 0;
      for (const [siteId, p] of this.sites) {
        const db = this.resolve(env, p.shard);
        const dal = redirectRuntimeDal(db, siteId);
        const list = byDb.get(db) ?? [];
        const nf = [...p.notFound.entries()].sort((a, b) => b[1].n - a[1].n);
        for (const [path, e] of nf) {
          if (used >= budget) break;
          list.push(dal.notFoundUpsert(path, e.n, Math.floor(e.at / 1000), e.ref));
          p.notFound.delete(path);
          used++;
        }
        for (const [id, e] of p.redirects) {
          if (used >= budget) break;
          list.push(dal.redirectHits(id, e.n, Math.floor(e.at / 1000)));
          p.redirects.delete(id);
          used++;
        }
        byDb.set(db, list);
        if (!p.notFound.size && !p.redirects.size) this.sites.delete(siteId);
        if (used >= budget) break;
      }
      this.writesToday += used;
      await Promise.all([...byDb].filter(([, s]) => s.length).map(([db, s]) => db.batch(s)));
      return used;
    } finally {
      this.flushing = false;
    }
  }

  /** Test helper. */
  reset(): void {
    this.sites.clear();
    this.lastFlush = 0;
    this.day = '';
    this.writesToday = 0;
  }
}

export const hitMonitor = new HitMonitor();

/** Referrer kept without query or fragment (they can carry personal data), at most 300 chars. */
export function cleanReferrer(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return `${u.origin}${u.pathname}`.slice(0, 300);
  } catch {
    return null;
  }
}
