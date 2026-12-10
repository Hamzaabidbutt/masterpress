# Performance results

## Publish path CPU (Phase 1 gate)

Command: `pnpm bench` (runs `tests/perf/publish-cpu.bench.ts`). Measured 2026-12-10, Node 22.23 (V8 12.4), cloud dev container.
Path measured: `JSON.parse(body)` → Zod envelope → single-pass walk (validate + HTML + text + TOC + links + FAQ) →
`JSON.stringify(content)` → page wrap (head, JSON-LD, header/footer/sidebar fragments) → SHA-256 ETag.

|  words | body KB | warm p50 | warm p99 | baseline p50 | baseline p99 | cold 1st, unprimed | cold 1st, primed |
| -----: | ------: | -------: | -------: | -----------: | -----------: | -----------------: | ---------------: |
|    760 |      11 |     0.14 |     0.54 |         0.31 |         0.60 |               5.59 |             0.56 |
|  2,217 |      31 |     0.31 |     0.67 |         0.79 |         1.50 |               9.46 |             1.10 |
|  5,156 |      76 |     0.78 |     1.44 |         1.86 |         2.53 |          **11.55** |         **3.22** |
| 15,062 |     204 |     2.39 |     4.78 |         5.53 |    **10.55** |              11.03 |             4.23 |

(ms; "baseline" = `--max-opt=1`, Ignition + Sparkplug only; cold = worst of 5 fresh processes)

**Gate: p99 ≤ 5 ms at 5,000 words → PASS (3.22 ms worst case, primed).**

### What the numbers forced

1. **Unprimed cold isolates fail the budget** (first call 11.5 ms at 5k words: lazy compilation, Zod 4's
   first-use setup, interpreter speed). Fix: `worker/src/publish/warm.ts` runs the publish path on a small document
   once per isolate in `ctx.waitUntil` after the first admin API response (that request is otherwise ~1 ms). The
   editor always makes several API calls (load post, autosave) before a publish, so publishes land on primed isolates.
   Not done at global scope, to keep cold starts of _public_ page isolates fast.
2. **Very long posts don't fit in rarely-run code** (10.5 ms p99 at 15k words, baseline tier). So:
   - body ≤ 80 KB (~5k words): full synchronous publish (walk + render + R2);
   - 80–256 KB (~5k–19k words): walk in the request (needed for validation and `content_html`), page render in the queue consumer;
   - > 256 KB: 413 with a "split this post" message (the importer stores such posts as drafts with a warning).
   Constants: `packages/shared/src/publish/limits.ts`.
3. Scheduled publishes and queue renders reuse the stored `content_html`, so they never walk the document again.

### Production verification

Node timing is a proxy (same V8). After deploying, check real CPU per invocation in
Workers Observability (`$workers.cpuTimeMs` for `POST /api/v1/posts/*`). Docs: OPERATIONS.md.
