/**
 * Per-isolate site version cache with background revalidation from D1 (ARCHITECTURE §1.3, fix #5).
 *  - First request for a site in an isolate: one blocking indexed read (PK lookup).
 *  - Afterwards: serve the cached copy; once it's older than REFRESH_MS, ONE background refresh per
 *    isolate (ctx.waitUntil) re-reads every site this isolate knows in a single `IN (...)` query.
 *  - Merges are monotonic (max per counter), so a lagging read replica can never move versions back.
 *  - A copy older than MAX_AGE_MS (a quiet isolate) is re-read before it is used, with a short time limit.
 * Cost: ≤ 1 query / 10 s / isolate ≈ 8.6k queries (one row each) a day per always-warm isolate. Zero KV writes on publish.
 */
import { clock } from '../lib/time';
import { mergeVersions, parseVersionsRow, type SiteVersions } from './versions';

export const REFRESH_MS = 10_000;
/**
 * An isolate that has not been asked for this long checks before answering: otherwise the first visitor
 * after a quiet spell would get pages from before the last publish. Under steady traffic the background
 * refresh keeps copies younger than this, so busy sites never wait.
 */
export const MAX_AGE_MS = 30_000;
/** Longest a request waits for that check; then the cached versions are used. */
const WAIT_MS = 400;
/** D1 allows 100 bound parameters per statement. */
export const MAX_IDS_PER_QUERY = 90;

export type VersionLoader = (ids: number[]) => Promise<Map<number, SiteVersions>>;

export class VersionStore {
  private readonly entries = new Map<number, { v: SiteVersions; at: number }>();
  private readonly firstLoads = new Map<number, Promise<SiteVersions | null>>();
  private refreshing: Promise<void> | null = null;

  constructor(
    private readonly refreshMs = REFRESH_MS,
    private readonly now: () => number = clock.nowMs,
  ) {}

  async get(
    siteId: number,
    load: VersionLoader,
    waitUntil: (p: Promise<unknown>) => void,
  ): Promise<SiteVersions | null> {
    const e = this.entries.get(siteId);
    if (!e) return this.firstLoad(siteId, load);
    const age = this.now() - e.at;
    if (age >= this.refreshMs && !this.refreshing) {
      const p = this.refreshAll(load).finally(() => {
        this.refreshing = null;
      });
      this.refreshing = p;
      waitUntil(p);
      // Only the request that started the read waits for it: a promise created by another request can't
      // be awaited safely in Workers.
      if (age >= Math.max(MAX_AGE_MS, this.refreshMs)) {
        await Promise.race([p, new Promise((r) => setTimeout(r, WAIT_MS))]);
        return this.entries.get(siteId)?.v ?? null;
      }
    }
    return e.v;
  }

  /** Apply versions we already know (e.g. the RETURNING row of our own publish). */
  observe(siteId: number, v: SiteVersions): SiteVersions {
    const merged = mergeVersions(this.entries.get(siteId)?.v, v);
    this.entries.set(siteId, { v: merged, at: this.now() });
    return merged;
  }

  peek(siteId: number): SiteVersions | undefined {
    return this.entries.get(siteId)?.v;
  }

  clear(): void {
    this.entries.clear();
    this.firstLoads.clear();
    this.refreshing = null;
  }

  private firstLoad(siteId: number, load: VersionLoader): Promise<SiteVersions | null> {
    let p = this.firstLoads.get(siteId);
    if (!p) {
      p = load([siteId])
        .then((m) => {
          const v = m.get(siteId);
          return v ? this.observe(siteId, v) : null;
        })
        .finally(() => this.firstLoads.delete(siteId));
      this.firstLoads.set(siteId, p);
    }
    return p;
  }

  private async refreshAll(load: VersionLoader): Promise<void> {
    const ids = [...this.entries.keys()];
    for (let i = 0; i < ids.length; i += MAX_IDS_PER_QUERY) {
      const chunk = ids.slice(i, i + MAX_IDS_PER_QUERY);
      try {
        const m = await load(chunk);
        for (const id of chunk) {
          const v = m.get(id);
          if (v) this.observe(id, v);
          else this.entries.delete(id); // site deleted
        }
      } catch {
        // Keep serving what we have; next request after refreshMs tries again.
        const at = this.now();
        for (const id of chunk) {
          const e = this.entries.get(id);
          if (e) e.at = at - this.refreshMs + 5_000; // retry in ~5 s, not on every request
        }
      }
    }
  }
}

export const SQL_VERSIONS = (n: number) =>
  `SELECT id, content_version AS cv, listing_versions AS lv, render_generation AS gen, config_version AS cfg FROM sites WHERE id IN (${Array(n).fill('?').join(',')})`;

export function d1VersionLoader(db: D1Database | D1DatabaseSession): VersionLoader {
  return async (ids) => {
    const { results } = await db
      .prepare(SQL_VERSIONS(ids.length))
      .bind(...ids)
      .all<{ id: number; cv: number; lv: string; gen: number; cfg: number }>();
    const m = new Map<number, SiteVersions>();
    for (const r of results) m.set(r.id, parseVersionsRow(r));
    return m;
  };
}

export const versionStore = new VersionStore();

/**
 * De-duplicates refresh work per key within an isolate: at most one in flight, and not again
 * until `cooldownMs` after the last start (stale-while-revalidate page refreshes).
 */
export class RefreshGate {
  private readonly last = new Map<string, number>();
  private readonly inflight = new Set<string>();
  constructor(
    private readonly cooldownMs = 10_000,
    private readonly now: () => number = clock.nowMs,
    private readonly max = 2000,
  ) {}

  tryAcquire(key: string): boolean {
    if (this.inflight.has(key)) return false;
    const t = this.last.get(key);
    const now = this.now();
    if (t !== undefined && now - t < this.cooldownMs) return false;
    if (this.last.size >= this.max) {
      const oldest = this.last.keys().next();
      if (!oldest.done) this.last.delete(oldest.value);
    }
    this.last.delete(key);
    this.last.set(key, now);
    this.inflight.add(key);
    return true;
  }

  release(key: string): void {
    this.inflight.delete(key);
  }
}
