/**
 * Per-invocation budget for cron ticks (Workers Free, verified against Cloudflare docs Dec 2026):
 *   - 50 external subrequests (fetch),
 *   - 1,000 subrequests to Cloudflare services (D1, R2, KV, Queues),
 *   - 50 D1 queries, where one `batch()` counts as one query,
 *   - 10 ms CPU.
 * The meter wraps the bindings and fetch so usage is counted where it happens, not estimated: tasks
 * ask `meter.fits(...)` before each unit of work, and tests assert the totals of a loaded tick.
 */
import type { Env } from '../env';

export interface Usage {
  d1: number;
  fetch: number;
  /** Calls to Cloudflare services (D1 included). */
  internal: number;
}

/** Platform limits per invocation. */
export const PLATFORM_LIMITS: Usage = { d1: 50, fetch: 50, internal: 1000 };
/** What a tick plans to use at most: headroom for the worker's own bookkeeping and retries. */
export const TICK_LIMITS: Usage = { d1: 40, fetch: 40, internal: 800 };

/**
 * Worst-case cost of rendering one post into R2: site row, post row, the page's batched loaders, R2 put.
 * Measured at 5 D1 / 6 service calls from a cold isolate (4 / 5 warm); the rest is headroom for themes
 * with more widget loaders. tests/worker/cron-budget.test.ts checks real renders against it.
 */
export const RENDER_COST: Usage = { d1: 8, fetch: 0, internal: 10 };

export class BudgetExceeded extends Error {
  constructor(readonly kind: keyof Usage) {
    super(`cron tick budget exceeded: ${kind}`);
    this.name = 'BudgetExceeded';
  }
}

export class Meter {
  readonly used: Usage = { d1: 0, fetch: 0, internal: 0 };
  constructor(readonly limits: Usage = TICK_LIMITS) {}

  left(kind: keyof Usage): number {
    return this.limits[kind] - this.used[kind];
  }
  /** True when `need` more of each kind still fits. */
  fits(need: Partial<Usage>): boolean {
    return (Object.keys(need) as Array<keyof Usage>).every((k) => (need[k] ?? 0) <= this.left(k));
  }
  /** Counts one call; throws before the platform limit would be hit. */
  count(kind: 'd1' | 'fetch' | 'r2' | 'kv' | 'queue') {
    if (kind === 'fetch') this.bump('fetch');
    else {
      if (kind === 'd1') this.bump('d1');
      this.bump('internal');
    }
  }
  private bump(k: keyof Usage) {
    if (this.used[k] + 1 > PLATFORM_LIMITS[k]) throw new BudgetExceeded(k);
    this.used[k]++;
  }
}

const D1_CALLS = new Set(['run', 'all', 'first', 'raw']);
const D1_DB_CALLS = new Set(['batch', 'exec']);

/** Maps metered statement proxies back to real statements (batch() needs the real ones). */
const real = new WeakMap<object, object>();

function meterStatement(stmt: D1PreparedStatement, meter: Meter): D1PreparedStatement {
  const proxy = new Proxy(stmt, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== 'function') return v;
      if (prop === 'bind')
        return (...args: unknown[]) =>
          meterStatement((v as (...a: unknown[]) => D1PreparedStatement).apply(target, args), meter);
      // Metered calls are all async: an overrun surfaces as a rejected promise, like any D1 error.
      if (typeof prop === 'string' && D1_CALLS.has(prop))
        return async (...args: unknown[]) => {
          meter.count('d1');
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      return (v as (...a: unknown[]) => unknown).bind(target);
    },
  });
  real.set(proxy, stmt);
  return proxy;
}

function meterD1<T extends D1Database | D1DatabaseSession>(db: T, meter: Meter): T {
  return new Proxy(db, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== 'function') return v;
      if (prop === 'prepare')
        return (sql: string) => meterStatement((target as D1Database).prepare(sql), meter);
      if (prop === 'withSession')
        return (...args: unknown[]) =>
          meterD1((v as (...a: unknown[]) => D1DatabaseSession).apply(target, args), meter);
      if (typeof prop === 'string' && D1_DB_CALLS.has(prop))
        return async (...args: unknown[]) => {
          meter.count('d1');
          const a =
            prop === 'batch'
              ? [(args[0] as object[]).map((s) => (real.get(s) ?? s) as D1PreparedStatement)]
              : args;
          return (v as (...x: unknown[]) => unknown).apply(target, a);
        };
      return (v as (...a: unknown[]) => unknown).bind(target);
    },
  });
}

/** Any other binding: every method call is one call to a Cloudflare service. */
function meterService<T extends object>(binding: T, meter: Meter, kind: 'r2' | 'kv' | 'queue'): T {
  return new Proxy(binding, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== 'function') return v;
      return async (...args: unknown[]) => {
        meter.count(kind);
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

/** The same Env with every D1 / R2 / KV / Queue binding counted against `meter`. */
export function meterEnv(env: Env, meter: Meter): Env {
  const out: Record<string, unknown> = { ...env };
  for (const [k, v] of Object.entries(env)) {
    if (k === 'DB' || /^DB_\d+$/.test(k)) out[k] = meterD1(v as D1Database, meter);
  }
  out.STORE = meterService(env.STORE, meter, 'r2');
  out.MEDIA = meterService(env.MEDIA, meter, 'r2');
  out.CONFIG = meterService(env.CONFIG, meter, 'kv');
  if (env.FANOUT) out.FANOUT = meterService(env.FANOUT, meter, 'queue');
  return out as unknown as Env;
}

export type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export function meterFetch(meter: Meter, f: Fetcher = (i, o) => fetch(i, o)): Fetcher {
  return async (input, init) => {
    meter.count('fetch');
    return f(input, init);
  };
}
