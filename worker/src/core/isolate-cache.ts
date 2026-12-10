import { clock as defaultClock } from '../lib/time';

/**
 * Small per-isolate TTL cache. Isolates are short-lived and memory-bounded (128 MB), so entries are
 * capped and evicted oldest-first (Map preserves insertion order).
 */
export class IsolateCache<V> {
  private readonly map = new Map<string, { v: V; exp: number }>();
  constructor(
    private readonly ttlMs: number,
    private readonly max = 500,
    private readonly now: () => number = defaultClock.nowMs,
  ) {}

  get(key: string): V | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (e.exp <= this.now()) {
      this.map.delete(key);
      return undefined;
    }
    return e.v;
  }

  /** Distinguishes "cached negative result" (null) from "not cached" (undefined). */
  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  set(key: string, v: V, ttlMs = this.ttlMs): void {
    if (this.map.has(key)) this.map.delete(key);
    else if (this.map.size >= this.max) {
      const oldest = this.map.keys().next();
      if (!oldest.done) this.map.delete(oldest.value);
    }
    this.map.set(key, { v, exp: this.now() + ttlMs });
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }
}
