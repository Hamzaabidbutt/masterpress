import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  d1VersionLoader,
  MAX_IDS_PER_QUERY,
  RefreshGate,
  VersionStore,
} from '../../worker/src/core/version-store';
import {
  bumpStatement,
  DepTracker,
  isCacheFresh,
  isStampFresh,
  MAX_TERM_DEPS,
  mergeVersions,
  parseVersionsRow,
  type SiteVersions,
  scopesForPostChange,
} from '../../worker/src/core/versions';
import { createSite } from './helpers';

const v = (cv: number, extra: Partial<SiteVersions> = {}): SiteVersions => ({
  cv,
  gen: 1,
  cfg: 1,
  lv: { _all: 1 },
  ...extra,
});

describe('freshness is monotonic (>=, fix #1)', () => {
  it('a page newer than the isolate’s view is fresh, so a lagging isolate never loops', () => {
    expect(isCacheFresh(5, v(5))).toBe(true);
    expect(isCacheFresh(6, v(5))).toBe(true);
    expect(isCacheFresh(4, v(5))).toBe(false);
  });

  it('stamps go stale on generation or any listing dep, and ignore unrelated scopes', () => {
    const site = v(9, { gen: 2, lv: { _all: 3, 'type:post': 2, 'term:7': 4, 'term:8': 9 } });
    expect(isStampFresh({ cv: 1, gen: 2, deps: { 'term:7': 4 } }, site)).toBe(true);
    expect(isStampFresh({ cv: 1, gen: 2, deps: { 'term:7': 3 } }, site)).toBe(false);
    expect(isStampFresh({ cv: 1, gen: 1, deps: {} }, site)).toBe(false);
    expect(isStampFresh({ cv: 1, gen: 3, deps: { 'term:99': 0 } }, site)).toBe(true);
  });

  it('merge takes the max of each counter', () => {
    const m = mergeVersions(
      v(5, { gen: 3, lv: { _all: 4, 'term:1': 2 } }),
      v(4, { gen: 3, lv: { _all: 2, 'type:post': 1 } }),
    );
    expect(m).toEqual({ cv: 5, gen: 3, cfg: 1, lv: { _all: 4, 'term:1': 2, 'type:post': 1 } });
  });

  it('a newer generation brings its own listing counters (recovery after a D1 restore)', () => {
    // Before the restore the isolate saw _all = 40; the restored database says 12, and `pnpm recover`
    // moved the generation past anything issued before.
    const m = mergeVersions(
      v(90, { gen: 7, lv: { _all: 40, 'term:1': 9 } }),
      v(1_800_000_000_000, { gen: 1_800_000_000_000, lv: { _all: 12 } }),
    );
    expect(m.lv).toEqual({ _all: 12 });
    expect(m.gen).toBe(1_800_000_000_000);
    // An older generation (a lagging replica) still never moves anything back.
    expect(mergeVersions(m, v(80, { gen: 7, lv: { _all: 40 } })).lv).toEqual({ _all: 12 });
  });
});

describe('dependency tracking (fix #2)', () => {
  it('records scopes with versions and collapses many terms into the type scope', () => {
    const site = v(1, { lv: { _all: 2, 'type:post': 5, 'term:3': 7 } });
    const d = new DepTracker();
    d.add('_all');
    d.add('term:3');
    expect(d.stamp(site)).toEqual({ _all: 2, 'term:3': 7 });
    for (let i = 0; i <= MAX_TERM_DEPS; i++) d.add(`term:${100 + i}`);
    expect(d.stamp(site)).toEqual({ _all: 2, 'type:post': 5 });
    expect(() => d.add('term:1;DROP')).toThrow();
  });

  it('a post change bumps old and new term scopes', () => {
    expect(scopesForPostChange('post', [1, 2], [2, 3]).sort()).toEqual([
      '_all',
      'term:1',
      'term:2',
      'term:3',
      'type:post',
    ]);
  });
});

describe('bump statement (one D1 write, zero KV)', () => {
  let site: number;
  beforeAll(async () => {
    site = await createSite('ver', ['ver.test']);
  });

  it('increments cv and the given scopes atomically, under concurrency', async () => {
    const run = (scopes: string[], gen = false) => {
      const s = bumpStatement(site, { scopes, generation: gen }, 1);
      return env.DB.prepare(s.sql)
        .bind(...s.params)
        .first<{ cv: number; lv: string; gen: number; cfg: number }>();
    };
    await Promise.all([run(['_all', 'type:post', 'term:4']), run(['_all', 'term:4']), run(['_all'], true)]);
    const row = await run([]);
    const got = parseVersionsRow(row!);
    expect(got.cv).toBe(5);
    expect(got.gen).toBe(2);
    expect(got.lv).toEqual({ _all: 4, 'type:post': 1, 'term:4': 2 });
  });

  it('rejects malformed scopes', () => {
    expect(() => bumpStatement(1, { scopes: ['"); DROP TABLE sites; --'] }, 1)).toThrow();
  });

  it('d1VersionLoader reads many sites in one query', async () => {
    const other = await createSite('ver2', ['ver2.test']);
    const m = await d1VersionLoader(env.DB)([site, other, 424242]);
    expect([...m.keys()].sort()).toEqual([site, other].sort());
    expect(m.get(other)?.cv).toBe(1);
  });
});

describe('VersionStore (D1 revalidation every 10 s per isolate, fix #5)', () => {
  function setup() {
    let now = 1_000_000;
    const store = new VersionStore(10_000, () => now);
    const db = new Map<number, SiteVersions>([
      [1, v(1)],
      [2, v(10)],
    ]);
    const load = vi.fn(
      async (ids: number[]) => new Map(ids.filter((i) => db.has(i)).map((i) => [i, db.get(i)!])),
    );
    const pending: Promise<unknown>[] = [];
    const waitUntil = (p: Promise<unknown>) => void pending.push(p);
    return { store, db, load, waitUntil, pending, tick: (ms: number) => (now += ms) };
  }

  it('first request blocks once; concurrent first requests share one load', async () => {
    const t = setup();
    const [a, b] = await Promise.all([
      t.store.get(1, t.load, t.waitUntil),
      t.store.get(1, t.load, t.waitUntil),
    ]);
    expect(a).toEqual(v(1));
    expect(b).toEqual(v(1));
    expect(t.load).toHaveBeenCalledTimes(1);
  });

  it('serves cached copy, then refreshes ALL known sites once in the background after 10 s', async () => {
    const t = setup();
    await t.store.get(1, t.load, t.waitUntil);
    await t.store.get(2, t.load, t.waitUntil);
    t.db.set(1, v(2));
    t.tick(9_999);
    expect((await t.store.get(1, t.load, t.waitUntil))?.cv).toBe(1);
    expect(t.pending).toHaveLength(0);
    t.tick(1);
    // stale-while-revalidate: still the old copy, one refresh scheduled, no duplicates
    expect((await t.store.get(1, t.load, t.waitUntil))?.cv).toBe(1);
    await t.store.get(2, t.load, t.waitUntil);
    await t.store.get(1, t.load, t.waitUntil);
    expect(t.pending).toHaveLength(1);
    await Promise.all(t.pending);
    expect(t.load).toHaveBeenLastCalledWith([1, 2]);
    expect((await t.store.get(1, t.load, t.waitUntil))?.cv).toBe(2);
    expect(t.load).toHaveBeenCalledTimes(3);
  });

  it('an isolate quiet for 30 s checks before it answers', async () => {
    const t = setup();
    await t.store.get(1, t.load, t.waitUntil);
    t.db.set(1, v(2));
    t.tick(30_000);
    expect((await t.store.get(1, t.load, t.waitUntil))?.cv).toBe(2);
    expect(t.load).toHaveBeenCalledTimes(2);
  });

  it('a lagging replica never moves versions backwards', async () => {
    const t = setup();
    await t.store.get(2, t.load, t.waitUntil);
    t.store.observe(2, v(12)); // our own publish's RETURNING row
    t.tick(30_000);
    await t.store.get(2, t.load, t.waitUntil);
    await Promise.all(t.pending);
    expect(t.store.peek(2)?.cv).toBe(12);
  });

  it('forgets deleted sites and backs off after a failed refresh', async () => {
    const t = setup();
    await t.store.get(1, t.load, t.waitUntil);
    await t.store.get(2, t.load, t.waitUntil);
    t.db.delete(2);
    t.tick(30_000);
    await t.store.get(1, t.load, t.waitUntil);
    await Promise.all(t.pending.splice(0));
    expect(t.store.peek(2)).toBeUndefined();

    t.load.mockRejectedValueOnce(new Error('D1 down'));
    t.tick(30_000);
    await t.store.get(1, t.load, t.waitUntil);
    await Promise.all(t.pending.splice(0));
    expect(t.store.peek(1)).toEqual(v(1));
    t.tick(1_000);
    await t.store.get(1, t.load, t.waitUntil);
    expect(t.pending).toHaveLength(0); // not hammering D1 on every request
    t.tick(5_000);
    await t.store.get(1, t.load, t.waitUntil);
    expect(t.pending).toHaveLength(1);
  });

  it('chunks refreshes to stay under the bound-parameter limit', async () => {
    const t = setup();
    for (let i = 1; i <= 200; i++) {
      t.db.set(i, v(1));
      await t.store.get(i, t.load, t.waitUntil);
    }
    t.load.mockClear();
    t.tick(30_000);
    await t.store.get(1, t.load, t.waitUntil);
    await Promise.all(t.pending);
    expect(t.load).toHaveBeenCalledTimes(Math.ceil(200 / MAX_IDS_PER_QUERY));
  });
});

describe('RefreshGate (page refresh de-dup)', () => {
  it('allows one in-flight refresh per key and enforces a cooldown', () => {
    let now = 0;
    const g = new RefreshGate(10_000, () => now);
    expect(g.tryAcquire('/a')).toBe(true);
    expect(g.tryAcquire('/a')).toBe(false);
    expect(g.tryAcquire('/b')).toBe(true);
    g.release('/a');
    expect(g.tryAcquire('/a')).toBe(false);
    now = 10_000;
    expect(g.tryAcquire('/a')).toBe(true);
  });
});
