/**
 * Publish-path limits, calibrated by tests/perf/publish-cpu.bench.ts (results in docs/PERF.md).
 *
 *  ≤ SYNC_RENDER_MAX_BODY_BYTES  validate + walk + render page + R2 put in the request       (~5k words, <= 3.3 ms primed)
 *  ≤ MAX_BODY_BYTES              validate + walk in the request; page render via the queue    (~19k words)
 *  >  MAX_BODY_BYTES             rejected with 413 ("split this post"); importer stores as draft + warning
 */
export const SYNC_RENDER_MAX_BODY_BYTES = 80 * 1024;
export const MAX_BODY_BYTES = 256 * 1024;
