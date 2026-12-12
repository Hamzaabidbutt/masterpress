# Performance

How masterPress stays inside the Workers free plan, and how to check it. All numbers here were
measured in Phase 6. Re-run the benchmarks after changes to rendering, publishing or dependencies.

| Check                   | Command                                         | Gate                                      |
| ----------------------- | ----------------------------------------------- | ----------------------------------------- |
| Publish CPU             | `pnpm bench` (first half)                       | p99 ≤ 5 ms at 5,000 words                 |
| Page render CPU         | `pnpm bench` (second half)                      | p99 ≤ 5 ms, every page type, both presets |
| Admin bundle            | `pnpm build`, then `pnpm test` (bundle.test.ts) | entry ≤ 100 KB gzip, routes ≤ 40 KB       |
| Lighthouse (mobile)     | `pnpm e2e`                                      | 100 in every category, 15 pages           |
| Cron tick budget        | `pnpm test` (cron-budget.test.ts)               | ≤ 50 fetches, ≤ 50 D1 queries per tick    |
| Query plans             | `pnpm test` (schema, search tests)              | every hot query uses an index             |
| Security headers        | `pnpm test` (headers.test.ts)                   | every response kind                       |
| Demo content end to end | `pnpm test` (seed.test.ts)                      | every page and internal link answers 200  |

## CPU (free plan: 10 ms per request)

Measured in Node 22 (same V8 as workerd). Inside workerd, timers don't advance during pure CPU work,
so it can't time itself. D1 and R2 waits are I/O and don't count as CPU.

### Page render on a cache miss

Only a cache miss renders. Edge and R2 hits do no rendering. The measurement covers layout
resolution, the theme render (the post body is stored as HTML when it is published), the inline
CSS, the JSON-LD and the three SHA-256 hashes (CSP and ETag).

| Page (blog preset)  | HTML  | warm p99 | baseline p99 |
| ------------------- | ----- | -------- | ------------ |
| Single, 2,000 words | 33 KB | 0.43 ms  | 0.37 ms      |
| Single, 5,000 words | 60 KB | 0.51 ms  | 0.39 ms      |
| Home, 10 cards      | 16 KB | 0.36 ms  | 0.39 ms      |
| Archive, 10 cards   | 17 KB | 0.35 ms  | 0.41 ms      |
| Search, 10 results  | 17 KB | 0.43 ms  | 0.40 ms      |
| 404                 | 8 KB  | 0.34 ms  | 0.31 ms      |

The business preset is within ±0.1 ms of these. The first render in a new isolate takes 3.0 ms in
the worst of 5 runs, because the code is compiled lazily on first use.

**ICU start-up.** The first use of any `Intl` API in a process costs about 10 ms. That covers date
formatting and even `Number#toLocaleString`, and 10 ms is the whole request budget. Before the fix,
a cold render took 13 ms. `worker/src/index.ts` now creates one `Intl.DateTimeFormat` in global
scope, which runs at Worker start-up. That has its own 1 s limit and is not charged to any request.

### Publish (Phase 1 gate)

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

#### What the numbers forced

1. **Unprimed cold isolates fail the budget** (first call 11.5 ms at 5k words: lazy compilation, Zod 4's
   first-use setup, interpreter speed). Fix: `worker/src/publish/warm.ts` runs the publish path on a small document
   once per isolate in `ctx.waitUntil` after the first admin API response (that request is otherwise ~1 ms). The
   editor always makes several API calls (load post, autosave) before a publish, so publishes land on primed isolates.
   Not done at global scope, to keep cold starts of _public_ page isolates fast.
2. **Very long posts don't fit in rarely-run code** (10.5 ms p99 at 15k words, baseline tier). So:
   - body ≤ 80 KB (~5k words): full synchronous publish (walk + render + R2);
   - 80–256 KB (~5k–19k words): walk in the request (needed for validation and `content_html`), page render in the queue consumer;
   - over 256 KB: 413 with a "split this post" message (the importer stores such posts as drafts with a warning).

   Constants: `packages/shared/src/publish/limits.ts`.

3. Scheduled publishes and queue renders reuse the stored `content_html`, so they never walk the document again.

#### Production verification

Node timing is a proxy (same V8). After deploying, check real CPU per invocation in
Workers Observability (`$workers.cpuTimeMs` for `POST /api/v1/posts/*`). Docs: OPERATIONS.md.

Re-run in Phase 6 (same machine class): 2.27 ms warm p99, 2.95 ms baseline p99 and 2.83 ms primed
cold at 5,156 words. The gate still passes. The ICU warm-up described above also takes ICU's 10 ms out
of the unprimed cold numbers. Global scope stays cheap otherwise: it creates one formatter, and the
publish path itself is still primed lazily.

## Worker bundle

| Change                                           | Upload   | gzip   |
| ------------------------------------------------ | -------- | ------ |
| Before Phase 6                                   | 2,507 KB | 452 KB |
| `import * as z from 'zod'` (locales tree-shaken) | 1,896 KB | 371 KB |
| Shard helpers moved out of the Drizzle module    | 1,678 KB | 335 KB |
| MCP server and OAuth (Rev 8)                     | 1,888 KB | 389 KB |

The MCP addition is mostly `marked` (81 KB, Markdown from AI apps), Zod's JSON Schema generator (49 KB, tool
input schemas, built once per isolate) and the HTML converter shared with the importer (30 KB). These sit
are evaluated at startup with everything else (see below).

#### Startup time vs request CPU (the "CPU limit exceeded" bug)

The free plan allows **10 ms of CPU per request**, but the global scope of the Worker runs in the startup
phase, which has its own **1 s** limit and is not billed to a request. Module evaluation (Zod schemas,
WebAuthn, the theme presets, the renderer, the importer) is expensive: about 130 ms in Node.

An earlier version loaded the admin app, the MCP handler, the public pipeline, cron and the queue code with
`await import()` inside the handlers, to keep public cold starts light. That moved ~100 ms of module
evaluation into the first request of every fresh isolate, which blew the 10 ms budget (reported on the
real account as "CPU limit reached"). Measured in Node after the first-use globals were touched:

| First request in a fresh isolate  | Lazy imports | Static imports |
| --------------------------------- | -----------: | -------------: |
| Admin (`/api/v1/health`)          |   ~90–145 ms |          ~2 ms |
| Public pipeline first use         |       ~26 ms |         ~0 ms¹ |
| `/mcp` first use                  |       ~13 ms |          ~1 ms |
| Startup (not billed to a request) |       ~90 ms |        ~130 ms |

¹ Loaded with the rest at startup. Hono also compiles its route matcher on the first match (~4 ms), so
`worker/src/index.ts` does that in global scope too.

Rules: **no `import()` anywhere in `worker/src`** (`tests/scripts/static-imports.test.ts` fails the build),
and don't do one-off expensive setup inside a handler. A cost is paid either in global scope (startup,
latency only) or per request (CPU, limited). Startup is parse time plus global scope; Wrangler reports
`startup_time_ms` on every deploy (limit 1 s). Node timings are a proxy for workerd's V8, so watch
`startup_time_ms` after deploying.

Keep these rules:

- Import Zod as `import * as z from 'zod'`. The named `{ z }` import pulls in every locale (about
  600 KB).
- Production code imports `db/shards`, never `db/client`, which loads Drizzle. Drizzle backs only the
  Phase 1 site-scoped DAL that the tenancy tests use.

Measure it with:

```bash
cd worker && npx wrangler deploy --dry-run --outdir /tmp/mp-bundle --metafile=/tmp/mp-meta.json
```

## Admin bundle (gzip)

The first load of `/admin` is the entry script (80 KB) and the stylesheet (8 KB), with no preloads.
Everything else loads when it is first used:

- every route
- the Tiptap editor (146 KB)
- the Zod schemas (26 KB)
- the WXR parser and the SEO analyser, each in a Web Worker
- the AVIF/WebP encoders (WASM)

`tests/scripts/bundle.test.ts` fails if the entry imports anything statically or a budget is
exceeded.

## Lighthouse (mobile, simulated throttling)

There are 15 pages in total.

- **Test-written sites:** the blog and business presets on pages the e2e writes itself.
- **Demo content:** both demo exports (`seed/`) imported through the admin.

Every page scores 100 in performance, accessibility, best practices and SEO. There is one exception
by design: search results are `noindex`, so Lighthouse's "is-crawlable" audit fails there on purpose,
and the e2e asserts the noindex instead.

The real content found a contrast bug the test-written pages didn't show. Footer widget titles were
faded to 70% opacity, which gave 4.11:1 on the blog preset's light footer. The fade is gone.

## Daily budgets

The free-plan arithmetic for requests, D1 rows, KV writes and R2 operations is in ARCHITECTURE §1.
The Usage page (`/admin/usage`) shows what is actually used.
