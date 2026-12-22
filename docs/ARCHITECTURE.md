# masterPress — Architecture Proposal (for approval)

Status: **DRAFT, awaiting approval**. No code is written until this is signed off.
Date: 2026-12-10. Target: Cloudflare Workers **Free** plan, Wrangler v4, `compatibility_date` = latest at build time.

---

## 0. Free-plan facts this design is built around (verified against Cloudflare docs, Dec 2026)

| Resource                          | Free limit                                                                                                                                 | Design consequence                                                                                                                                                                                                              |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker requests                   | 100,000 / day (account-wide)                                                                                                               | **Every HTML page view costs 1 request.** Static assets are free _only if the Worker is not invoked_ → admin SPA, theme CSS, fonts served by Static Assets. Media served from an **R2 custom domain** (not through the Worker). |
| CPU                               | 10 ms / request **and** 10 ms / cron invocation                                                                                            | No rendering of many pages in one invocation. Fan-out work is split into small units (Queue messages / cron ticks). No PBKDF2 at OWASP iteration counts.                                                                        |
| Subrequests                       | 50 external + 1,000 to CF services / invocation                                                                                            | Broken-link checker ≤ 40 URLs per tick. D1 calls are batched.                                                                                                                                                                   |
| Cron Triggers                     | **5 per account**                                                                                                                          | We use 2 (5-minute dispatcher + nightly).                                                                                                                                                                                       |
| D1                                | 10 DBs, **500 MB per DB**, 5 GB total, 5M rows read/day, 100k rows written/day; queries **fail** when exceeded (enforced since 2026-09-01) | Indexes on every query path; write-amplification avoided (no per-view writes); data layer supports **sharding sites across multiple D1 DBs** to escape the 500 MB cap.                                                          |
| KV                                | 100k reads/day, **1,000 writes/day**, eventually consistent (~60 s)                                                                        | KV holds only host→site and static site config (written on domain/settings changes, a few per day). **Content versions are NOT in KV**: they're read from D1 (see §1.3), so publishing and importing never consume KV writes.   |
| WAF (per zone)                    | 5 custom rules, 1 rate-limiting rule (IP, 10 s period, 10 s block)                                                                         | Scanner paths blocked and `/search`, `/_mp/comment`, auth endpoints rate-limited **before** the Worker runs (blocked requests don't count). See §6.13.                                                                          |
| R2                                | 10 GB, 1M Class A / mo, 10M Class B / mo                                                                                                   | Pre-rendered HTML + sitemaps + feeds in a **private** bucket; media in a **public** bucket behind a custom domain.                                                                                                              |
| Queues                            | **Now on Free** (since Feb 2026): 10k ops/day (~3.3k messages)                                                                             | Used for publish fan-out (sitemaps, feeds, IndexNow). D1-table fallback if the budget is exhausted.                                                                                                                             |
| Cache API                         | Works on **custom domains only** (not `*.workers.dev`), per-datacenter, not replicated                                                     | Edge HTML cache is only active on custom domains. On workers.dev everything still works, just served from R2.                                                                                                                   |
| Workers Caching (`cache.enabled`) | Cached hits are **still billed as requests**, and host isn't in the key                                                                    | **Not used.** We use the Cache API (`caches.default`), whose key includes the host.                                                                                                                                             |
| Durable Objects                   | Available on Free (SQLite)                                                                                                                 | Not needed for v1; kept as an option.                                                                                                                                                                                           |
| Workers AI                        | 10k neurons/day                                                                                                                            | Optional AI helper, off by default, hard daily cap.                                                                                                                                                                             |

**Bottom line for capacity:** ~95,000 HTML page views/day across _all_ sites (the rest of the 100k is reserved for admin API, cron, search, comments). Images/CSS/fonts don't count. Above that, the upgrade path is Workers Paid ($5/mo) with zero code changes (README will cover it).

---

## 1. High-level architecture

```
                        ┌──────────────────────────── Cloudflare edge ─────────────────────────────┐
 Browser ─► site-a.com ─┤                                                                           │
 Browser ─► site-b.com ─┤  Workers Static Assets (FREE, Worker not invoked)                         │
                        │    /_mp/t/<theme>.<hash>.css, /_mp/fonts/*, /admin/assets/*  (immutable)  │
                        │                                                                           │
                        │  masterpress Worker (1 Worker, all sites)                                 │
                        │    fetch()     → public pipeline | admin API (admin host only)            │
                        │    scheduled() → every-minute dispatcher, nightly jobs                    │
                        │    queue()     → publish fan-out consumer                                 │
                        │                                                                           │
                        │   Isolate memory ─► KV (CONFIG) ─► D1 (DB, DB_2…) ─► R2 (STORE, private)  │
                        │                                                                           │
 Browser ─► media.<yourdomain> ──► R2 (MEDIA, public bucket via custom domain, CDN-cached; FREE)   │
                        └───────────────────────────────────────────────────────────────────────────┘
 Admin ─► admin.<yourdomain>/admin  (React SPA from static assets; /api/* hits the Worker)
```

### 1.1 Hosts

- **Admin host** (one, e.g. `admin.example.com`, env `ADMIN_HOST`): serves the SPA, `/api/*`, post previews, sign-in. Reason: passkeys are bound to one RP ID (domain); one admin host means one passkey (or one password) works for every site. `/admin` on a public site domain → 302 to the admin host.
- **Site hosts** (many): public pages only. `/api/*` is not routed on public hosts except the narrow public endpoints (`/_mp/comment`, `/_mp/search` if JS search enabled).
- **Media host** (one, e.g. `media.example.com`, env `MEDIA_HOST`): R2 public bucket custom domain. Optional per-site media host later (a bucket can have multiple custom domains).

### 1.2 Public request pipeline (GET/HEAD)

```
-1. WAF custom rules / rate-limit rule (zone level) → scanners & floods blocked, Worker not invoked.
0. Static asset match? → served free, Worker not invoked.
1. Resolve site by Host
     isolate Map → KV "host:<hostname>" + "site:<id>" (static config) → D1 fallback (never writes KV on a page view)
     versions {cv, lv{…}, gen}: isolate copy, revalidated from D1 in the background at most every 30 s (§1.3)
2. Normalize URL: canonical paths have NO trailing slash ("/x/" and "//x" 301 to "/x"; rev 4), lowercase host,
   strip utm_* / fbclid / gclid from the cache key, 301 to primary domain if request came via an alias domain.
3. Redirects: resolved inside the render batch (exact match + longest prefix), so a cached page never pays for
   them and a redirect response is itself edge-cached (rev 4). A compiled in-isolate map from R2 is only worth
   adding if a site holds thousands of regex redirects (Phase 4 redirect manager).
4. Edge cache: caches.default.match(key = normalized URL)
     HIT and entry.cv >= isolate.cv → serve (304 if If-None-Match matches ETag).                  ◄ no D1, no R2
       (>= not ==: the isolate's copy of cv can lag behind a page rendered elsewhere; a NEWER page is never "stale")
     HIT and entry.cv <  isolate.cv → serve stale NOW, ctx.waitUntil(refresh)                     ◄ stale-while-revalidate
       refresh is de-duplicated per isolate (in-flight Set + 10 s cooldown per key AND target cv), so it can
       never loop, and a newer publish is never held back by the cooldown of an older refresh
5. MISS → R2 STORE "sites/<id>/html/<path>/index.html" (custom metadata: etag, gen, deps, cv)
     fresh (gen and every recorded dependency version >= site's) → serve + waitUntil(cache.put)
     stale → serve stale + waitUntil(re-render → R2 put → cache.put)
   Every stored copy is stamped with the versions *read from D1 at render time*, never with the isolate's
   possibly-older copy, so stamps only move forward.
6. R2 MISS → render from D1 (Sessions API, "first-primary": a render that is written to R2 must not be
     built from a lagging replica, or a fresh stamp could cover old content)
     → serve + waitUntil(R2 put + cache.put)
     404 → theme 404 page, cached 60 s, never stored in R2, throttled 404 log write (see §6.4)
     search results → edge-cached per normalized query, never stored in R2, noindex
Browser copies: `Cache-Control: public, max-age=60, stale-while-revalidate=600` with a strong ETag (304s).
Visitors therefore see a change within ~30 s (isolate version revalidation) + up to 60 s (their own cache).
```

**Deviation from the brief, for your approval:** the brief says cache key = URL + content version. I propose key = URL only, with the version stored in a response header (`x-mp-cv`) and compared on read. Same instant invalidation, but it enables true stale-while-revalidate: after a publish, the first visitor per datacenter gets the previous copy instantly while the new one is fetched in the background, and nobody ever waits on a render except for a never-rendered URL. (With version-in-key, every page in every datacenter becomes a cold miss after each publish.)

### 1.3 Versions, dependency tracking, invalidation

**Counters (per site, in the `sites` row in D1, all monotonic):**

| Counter                                   | Bumped when                                                                                                                                                | Effect                                                                                        |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `content_version` (`cv`)                  | any change that can alter any public output                                                                                                                | Edge-cache entries with `cv < site.cv` are served stale once and refreshed in the background. |
| `listing_versions` (`lv`, small JSON map) | publish / unpublish / re-date / re-term a post. Bumps `lv._all`, `lv.type:<type>` and `lv.term:<id>` for each term the post had before or after the change | Pages that _used_ those listings are stale.                                                   |
| `render_generation` (`gen`)               | theme switch, theme/customizer settings, header/footer/sidebar layouts, menus, site identity                                                               | _All_ R2 copies are stale; they're re-rendered lazily on the next hit, with no mass delete.   |

**Dependency tracking (fix for single pages showing out-of-date "Recent posts", related posts, prev/next):**
Dependencies are recorded automatically by the data loaders, not by hand in templates. Every loader that reads a listing calls `deps.add(scope)`:

- the "Recent posts" widget/block, home page, feeds, and post-type archive → `type:<type>` (or `_all` for mixed lists)
- related posts by term, and term archives → `term:<id>`
- prev/next links → `type:<type>` (the neighbours of a post can change whenever any post of that type is published or re-dated)
- a single post with no dynamic parts → no listing deps (only `gen` + its own explicit overwrite at publish)

At render, the set of `{scope: version}` actually used is stored in the R2 object's metadata (`deps`). A stored page is fresh only if `gen` matches **and** each recorded dependency version is `>=` the site's current one. So adding a "Recent posts" widget to the sidebar automatically makes every page that shows the sidebar depend on `type:post`, with nothing to configure. Publishing a `product` doesn't touch blog posts that only show `type:post` widgets. To bound metadata size, when a page uses more than 8 term scopes they are collapsed to `type:<type>`.

**Where versions are read (fix for the KV-guard gap):** versions come from **D1, not KV**.

- Each isolate keeps `{cv, lv, gen}` per site it has served. When the copy is older than 30 s, the next request **serves from the current copy immediately** and revalidates it in `ctx.waitUntil` with one indexed read: `SELECT id, content_version, listing_versions, render_generation, config_version FROM sites WHERE id IN (…)`, covering all sites the isolate has seen (read replica via Sessions API).
- The only request that waits on D1 is the first one in a fresh isolate, which must resolve the site anyway.
- Cost: at most 1 row read per site per isolate per 30 s, and never more than 1 per Worker request. That's ≤ 100k rows/day = **≤ 2% of the 5M D1 read budget** in the worst case.
- **Propagation: ≤ ~30 s globally** (plus read-replica lag, usually under a second). This is better than KV's ~60 s, and publishes cost **zero KV writes**.
- Deviation from the acceptance criterion: a cache hit never _waits_ on D1, but an isolate does a background version check at most once every 30 s. I believe this matches the intent of "no D1 query on a cache hit"; the test asserts that the hit path makes no awaited D1 call.

KV now holds only static data (`host:<hostname>` and `site:<id>` config: theme, locale, shard, primary host). It's written only when domains or site settings change, so the KV write budget can't be exhausted by publishing or importing, and the "KV guard" fallback is removed.

### 1.4 Publish flow, and staying under 10 ms CPU

**CPU strategy.** A 5,000-word post is about 30–60 KB of Tiptap JSON, so the save path is designed to touch it as little as possible:

- **Single pass over the document.** One hand-written walker validates the node/mark/attribute allow-list _and_ emits the sanitized HTML, plain text, word count, heading outline (TOC), and link list together. Zod validates only the envelope (title, slug, status, SEO fields, term ids), never the deep content tree.
- **No separate minify pass.** The JSX/block renderer emits no insignificant whitespace by construction.
- `content_html` is cached on the post row, so rendering the full page reuses it and only wraps the layout around it. Header and footer fragments are pre-rendered (§6.14).
- Heavy derived work (SEO analysis, readability, keyword density) runs in the browser and is only _stored_ by the server.

**Phase 1 benchmark gate (moved forward from Phase 3).** `tests/perf/publish-cpu.bench.ts` runs the real save + render code on fixtures of 500, 2,000, 5,000 and 15,000 words with tables, lists, images, embeds and FAQ blocks.

- Inside workerd, timers don't advance during pure CPU work, so the bench runs the same modules under Node/V8 for numbers.
- Real CPU time is then verified on a deployed preview Worker via Workers Observability `cpuTime`.
- Budget: **p99 ≤ 5 ms** for the synchronous path at 5,000 words, leaving headroom under the 10 ms limit.
- If the budget is missed, the queue-render fallback below becomes the default for documents above the measured threshold.

**Flow (one admin request):**

1. Envelope validation + single-pass content walk → one `db.batch([...])`: update post (incl. `content_html`, `content_text`), insert revision, `post_terms` sort keys, `seo_meta`, FTS row, links, auto-redirect if the slug changed, `indexnow_queue`, audit log, **version bumps** (`cv`, affected `lv` scopes). That's one D1 round trip and 0 KV writes.
2. **Fast path** (doc under threshold): render the page → R2 put with metadata `{etag, gen, deps, cv}`.
   **Fallback path** (large doc, or the CPU-budget guard trips): skip rendering and enqueue `render:post:<id>`. Until the consumer writes R2, the cache/R2 copy is stale and visitors get the previous version (or a D1 render on a cold miss). The editor shows "Published, live within a few seconds".
3. Enqueue fan-out: affected sitemap chunk(s) + index, RSS/Atom/JSON feeds (site + affected terms), `llms.txt`, IndexNow batch. Each queue message is one small unit of work.
4. Scheduled posts: the 5-minute cron picks up `status='scheduled' AND scheduled_for <= now` (partial index), max 10 per tick, through the same publisher (always using the queue-render path).

**Importer and bulk operations never bump per item.** Import batches write rows with a `bulk` flag: no per-post render, no IndexNow, no fan-out, and no version bump per batch. When the import finishes, a single finalize step bumps `cv`, all `lv` scopes and `gen` once, enqueues a full sitemap/feed rebuild, and sends one IndexNow batch. The same applies to bulk edit, bulk trash and term merges.

### 1.5 Cron (2 of the 5 allowed triggers)

- `*/5 * * * *` dispatcher (288 invocations/day ≈ 0.3% of the request budget; scheduled posts go live up to 5 min late). Each tick runs **one** task by priority: scheduled publish → render_queue fallback drain → IndexNow batch → backup continuation → broken-link batch (≤ 40 URLs) → cleanup. Cursor state lives in `jobs`.
- `17 3 * * *` nightly: purge trash > 30 days, expire sessions/invites, prune 404 log, snapshot usage. (Starting a backup every night was planned here and dropped in Phase 6: D1 Time Travel already gives a restore point for every minute of the last 7 days, and a full export reads every row of the site each time. Backups start from the admin.)

---

## 2. Key technical decisions

| Area             | Choice                                                                                                                                                                                                                                              | Why                                                                                                                                                                                                                                |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Router           | Hono 5                                                                                                                                                                                                                                              | Tiny, fast, first-class Workers + JSX.                                                                                                                                                                                             |
| Public templates | `hono/jsx` SSR, rendered at publish time                                                                                                                                                                                                            | Zero client JS.                                                                                                                                                                                                                    |
| ORM              | Drizzle (D1 driver) + `drizzle-kit` generating SQL into `/migrations`, applied with `wrangler d1 migrations apply`                                                                                                                                  | FTS5 tables/triggers hand-written in SQL migrations.                                                                                                                                                                               |
| Read replicas    | D1 Sessions API: public = `first-unconstrained`; admin = bookmark cookie (read-your-writes)                                                                                                                                                         |                                                                                                                                                                                                                                    |
| Admin SPA        | **React 19** + Vite + Tailwind v4 + shadcn/ui + TanStack Router/Query                                                                                                                                                                               | Served as static assets, so its size never touches the Worker. Preact would fight shadcn/ui for little gain.                                                                                                                       |
| Editor           | **Tiptap 3** (ProseMirror JSON)                                                                                                                                                                                                                     | Mature block ecosystem; JSON stored, HTML rendered server-side by an allow-list renderer (sanitized by construction).                                                                                                              |
| Images           | Browser-side: `@jsquash/avif` + `@jsquash/webp` (WASM) in a Web Worker; widths 320/640/960/1280/1920 + LQIP                                                                                                                                         | One multipart upload per image (1 Worker request), Worker streams parts to R2.                                                                                                                                                     |
| Auth             | **Email + password** (PBKDF2 + server-side pepper, rev 9) with optional **passkeys** (`@simplewebauthn/server`; challenge in a signed short-lived cookie), sessions in D1                                                                           | PBKDF2 at OWASP's 600k iterations can't fit 10 ms CPU, so the pepper carries the weight (see Rev 9). Bootstrap/recovery via one-time invite links printed by a CLI script. Optional Cloudflare Access JWT check in front of admin. |
| Usage page       | Cloudflare **GraphQL Analytics API** (Workers invocations, D1 rows read/written, KV ops, R2 ops), plus internal counters for KV writes / AI / IndexNow                                                                                              | Exact numbers with zero per-view writes. Needs a read-only API token (optional; without it the page shows internal estimates only).                                                                                                |
| Custom domains   | Workers Custom Domains API from the superadmin UI if `CF_API_TOKEN` (Workers Routes:Edit + Zone:Read) is set; otherwise step-by-step instructions                                                                                                   |                                                                                                                                                                                                                                    |
| Themes           | **One builder theme ("Atlas") with a Kadence-style header/footer builder, sidebar manager and customizer**, shipped with two starter presets (Blog, Business). Compiled into the Worker; layouts and settings are data, editable at runtime (§6.14) | Uploading theme _code_ at runtime would need Dynamic Workers (paid). Our own implementation of the same _kind_ of features; no code, assets or branding taken from Kadence.                                                        |
| Lint/format      | Biome                                                                                                                                                                                                                                               | Fast, single tool.                                                                                                                                                                                                                 |
| Tests            | Vitest + `@cloudflare/vitest-pool-workers` (real D1/KV/R2/Queues in Miniflare) for the Worker; Vitest + Testing Library for admin; Playwright + Lighthouse CI for themes                                                                            |                                                                                                                                                                                                                                    |

---

## 3. Folder structure (pnpm monorepo)

```
masterpress/
├─ package.json                 # root scripts: dev, build, test, deploy, setup
├─ pnpm-workspace.yaml
├─ tsconfig.base.json
├─ biome.json
├─ .github/workflows/ci.yml     # typecheck, lint, test, build (no deploy unless you ask)
├─ README.md
├─ docs/
│  ├─ ARCHITECTURE.md           # this file
│  ├─ PERF.md                   # CPU, bundle and Lighthouse budgets, and how to measure them
│  └─ OPERATIONS.md             # updates, monitoring, backups, D1 Time Travel restore, lost access
│
├─ worker/                      # API + public rendering + cron + queue consumer
│  ├─ wrangler.jsonc            # D1 (DB [+DB_2…]), KV CONFIG, R2 STORE + MEDIA, ASSETS, Queue, crons, AI (optional)
│  ├─ src/
│  │  ├─ index.ts               # export default { fetch, scheduled, queue }
│  │  ├─ env.ts                 # typed bindings + vars
│  │  ├─ app.ts                 # Hono app: host split (admin vs public)
│  │  ├─ core/                  # site-resolver, isolate-cache (LRU+TTL), versions, url-normalize, kv-guard
│  │  ├─ db/
│  │  │  ├─ schema/             # Drizzle schema (control.ts, content.ts)
│  │  │  ├─ client.ts           # D1 Sessions API wrapper, shard selection
│  │  │  └─ dal/                # SITE-SCOPED repositories (the only DB access allowed outside db/)
│  │  ├─ auth/                  # webauthn, sessions, csrf, rbac (capabilities), throttle, access-jwt
│  │  ├─ api/                   # /api/v1/* routes: sites, users, posts, terms, media, menus, theme-parts,
│  │  │                         #   settings, seo, redirects, 404s, comments, import, usage, ai, backups,
│  │  │                         #   oauth (consent API, connected apps)
│  │  ├─ oauth/                 # OAuth 2.1 server for AI apps: metadata, clients (CIMD/DCR), tokens
│  │  ├─ mcp/                   # POST /mcp: protocol handler (both eras), tools, Markdown conversion
│  │  ├─ public/                # pipeline (cache→R2→render), routes (single, archive, search, feeds,
│  │  │                         #   sitemaps, robots, llms, comments POST), redirects, 404 logging
│  │  ├─ render/                # page data loaders + theme invocation + HTML minify + ETag + CSP builder
│  │  ├─ seo/                   # head tags, JSON-LD graph builders, sitemap/news/image writers, hreflang,
│  │  │                         #   robots/llms generators, IndexNow client
│  │  ├─ publish/               # publisher, dependency resolver, fan-out producer
│  │  ├─ cron/                  # dispatcher + tasks (scheduled, backup, linkcheck, cleanup, usage)
│  │  ├─ queue/                 # consumer (sitemaps, feeds, indexnow)
│  │  └─ lib/                   # errors, ids, time/tz, security headers
│  └─ tsconfig.json
│
├─ admin/                       # React SPA → built into worker/dist-assets/admin
│  ├─ index.html, vite.config.ts
│  └─ src/
│     ├─ routes/                # dashboard, posts, pages, cpt/:type, media, taxonomies, menus,
│     │                         #   appearance/{customizer, header, footer, sidebars, hooks},
│     │                         #   comments, seo/*, redirects, 404s, settings/*, sites (superadmin),
│     │                         #   users, import, usage, audit
│     ├─ components/ui/         # shadcn/ui
│     ├─ editor/                # Tiptap setup + custom blocks (FAQ, TOC, callout, image, embed, reusable, html)
│     ├─ seo/                   # SERP preview, score panel, schema editor, social preview
│     ├─ workers/               # image-encode.worker.ts, wxr-parse.worker.ts, seo-analyze.worker.ts
│     └─ lib/                   # api client (CSRF header, bookmark), auth (passkeys), autosave (IndexedDB)
│
├─ packages/
│  └─ shared/                   # used by worker AND admin
│     ├─ schemas/               # Zod schemas = API contract
│     ├─ blocks/                # Tiptap JSON → HTML/JSX allow-list renderer, text extraction, TOC builder
│     ├─ seo-analysis/          # content analyzer (keyword checks, readability, passive voice, links) — pure TS
│     ├─ serp/                  # pixel-width tables (Arial 20px title / 14px desc), truncation
│     ├─ jsonld/                # schema.org type builders + validators
│     └─ util/                  # slugify, paths, permalinks, dates/tz
│
├─ themes/                     # ISOMORPHIC: no Worker APIs, so the admin can render live previews in the browser
│  ├─ shared/                   # primitives: Head, Picture (srcset/avif/webp), Breadcrumbs, TOC, Pagination
│  └─ atlas/
│     ├─ manifest.ts            # areas, element registry, template list, customizer schema
│     ├─ builder/               # header/footer row→zone→element renderer, mobile drawer (popover API, no JS)
│     ├─ elements/              # logo, nav, search, button, html, social, divider, widget-area, copyright, …
│     ├─ templates/             # single, page, archive, search, author, 404, home
│     ├─ customizer/            # settings schema + CSS-variable generator
│     ├─ presets/               # blog.json, business.json (layouts + customizer + demo menus/widgets)
│     └─ styles/                # base.css (hashed, shared), critical.css (inlined)
│
├─ migrations/                  # 0001_control.sql, 0002_content.sql, 0003_fts.sql, …
├─ tests/
│  ├─ worker/                   # tenancy-isolation, pipeline/cache, publish, auth, rbac, redirects,
│  │                            #   sitemaps, feeds, schema/jsonld, cron, queue, limits (subrequest/query counts)
│  ├─ admin/
│  ├─ e2e/                      # Playwright: editor→publish→live, importer, passkey (virtual authenticator)
│  ├─ scripts/                  # script tests: wrangler.jsonc patches, deploy walkthrough (fake wrangler), seed, bundle budget
│  └─ perf/                     # CPU benchmarks: publish path and page render
├─ seed/                        # 2 demo sites (blog + business) as WordPress exports, generated from content.ts
└─ scripts/
   ├─ setup.ts                  # `pnpm bootstrap` (pnpm reserves `setup`): create D1/KV/R2/Queue → patch wrangler.jsonc ids → migrate → deploy → superadmin invite
   ├─ invite.ts                 # create superadmin/user invite (recovery)
   ├─ shard.ts                  # pnpm shard add: create and bind DB_N (new sites only)
   ├─ migrate.ts                # pnpm migrate: apply migrations to every bound database
   ├─ recover.ts                # pnpm recover: after a D1 Time Travel restore (counters + KV)
   ├─ seed.ts                   # pnpm seed: seed/content.ts → seed/*.xml
   ├─ waf.ts                    # pnpm waf: free-plan WAF rules
   └─ build-theme-css.ts        # Atlas CSS → hashed asset + manifest
```

---

## 4. Database schema

Conventions: `INTEGER` ids (rowid), timestamps are Unix seconds (`INTEGER`), JSON stored as `TEXT` with `CHECK(json_valid(...))`. Every content table has `site_id`, and **every index on a content table, including `WITHOUT ROWID` primary keys, starts with `site_id`**. There are exactly four exceptions, deliberate cross-site indexes used only by cron and marked ⚙: `posts_sched`, `posts_trashed`, `links_due`, `render_queue_age`. They are listed by name in the test's allowlist (§5). Control-DB tables are global by design and exempt.

### 4.1 Control DB (`DB`, always the primary database)

```sql
CREATE TABLE sites (
  id                INTEGER PRIMARY KEY,
  handle            TEXT NOT NULL UNIQUE,              -- short slug, used in R2 keys
  name              TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','maintenance','archived')),
  shard             TEXT NOT NULL DEFAULT 'DB',        -- which D1 binding holds this site's content
  theme             TEXT NOT NULL DEFAULT 'blog',
  locale            TEXT NOT NULL DEFAULT 'en',
  timezone          TEXT NOT NULL DEFAULT 'UTC',
  content_version   INTEGER NOT NULL DEFAULT 1,
  listing_versions  TEXT NOT NULL DEFAULT '{"_all":1}' CHECK (json_valid(listing_versions)), -- {"_all":n,"type:post":n,"term:12":n}
  render_generation INTEGER NOT NULL DEFAULT 1,
  config_version    INTEGER NOT NULL DEFAULT 1,        -- redirects map / site config reload
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER
);

CREATE TABLE domains (
  id           INTEGER PRIMARY KEY,
  site_id      INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  hostname     TEXT NOT NULL UNIQUE COLLATE NOCASE,
  is_primary   INTEGER NOT NULL DEFAULT 0,
  kind         TEXT NOT NULL DEFAULT 'custom' CHECK (kind IN ('custom','workers_dev','alias')),
  cf_domain_id TEXT,                                   -- Workers Custom Domain id when automated
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','error')),
  created_at   INTEGER NOT NULL
);
CREATE INDEX domains_site ON domains(site_id);
CREATE UNIQUE INDEX domains_one_primary ON domains(site_id) WHERE is_primary = 1;

CREATE TABLE users (
  id            INTEGER PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name  TEXT NOT NULL,
  is_superadmin INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at INTEGER NOT NULL, last_login_at INTEGER
);

CREATE TABLE passkeys (
  id           TEXT PRIMARY KEY,                       -- credential id (base64url)
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key   BLOB NOT NULL,
  sign_count   INTEGER NOT NULL DEFAULT 0,
  transports   TEXT, aaguid TEXT, backed_up INTEGER NOT NULL DEFAULT 0,
  nickname     TEXT,
  created_at INTEGER NOT NULL, last_used_at INTEGER
);
CREATE INDEX passkeys_user ON passkeys(user_id);

CREATE TABLE sessions (
  id           TEXT PRIMARY KEY,                       -- SHA-256 of the cookie token (token never stored)
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
  ip_hash TEXT, user_agent TEXT
);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE INDEX sessions_expiry ON sessions(expires_at);   -- ⚙ cleanup

CREATE TABLE invites (
  token_hash    TEXT PRIMARY KEY,
  email         TEXT NOT NULL COLLATE NOCASE,
  site_id       INTEGER REFERENCES sites(id) ON DELETE CASCADE,
  role          TEXT CHECK (role IN ('admin','editor','author','contributor')),
  is_superadmin INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER, expires_at INTEGER NOT NULL, used_at INTEGER
);

CREATE TABLE auth_throttle (                           -- login/registration rate limiting
  key TEXT PRIMARY KEY,                                -- 'ip:<hash>' | 'email:<hash>'
  window_start INTEGER NOT NULL, attempts INTEGER NOT NULL
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY,
  site_id INTEGER, user_id INTEGER,
  action TEXT NOT NULL, entity_type TEXT, entity_id TEXT,
  meta TEXT CHECK (meta IS NULL OR json_valid(meta)),
  ip_hash TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX audit_site ON audit_log(site_id, created_at DESC);
CREATE INDEX audit_user ON audit_log(user_id, created_at DESC);

-- Role assignments live in the CONTROL DB: auth checks and "which sites can I access" must work
-- without querying every shard. (Fixes the content-DB index that didn't start with site_id.)
CREATE TABLE memberships (
  site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role    TEXT NOT NULL CHECK (role IN ('admin','editor','author','contributor')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (site_id, user_id)
) WITHOUT ROWID;
CREATE INDEX memberships_user ON memberships(user_id);  -- control DB: not subject to the site_id-first rule

CREATE TABLE usage_daily (                             -- only written by admin/cron paths, never page views
  day TEXT NOT NULL, metric TEXT NOT NULL, value INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, metric)
) WITHOUT ROWID;

CREATE TABLE jobs (                                    -- cron cursors / locks
  name TEXT PRIMARY KEY, state TEXT, locked_until INTEGER, updated_at INTEGER NOT NULL
);
```

### 4.2 Content tables (live in the site's shard; v1 = same `DB`)

```sql
CREATE TABLE authors (                                 -- per-site public author profile (role lives in control.memberships)
  site_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
  author_slug TEXT NOT NULL, display_name TEXT NOT NULL, bio TEXT,
  avatar_media_id INTEGER, social TEXT,                -- JSON sameAs links for Person schema
  created_at INTEGER NOT NULL,
  PRIMARY KEY (site_id, user_id)
) WITHOUT ROWID;
CREATE UNIQUE INDEX authors_slug ON authors(site_id, author_slug);

CREATE TABLE settings (                                -- general, reading/homepage, theme.<name>, seo.*,
  site_id INTEGER NOT NULL, key TEXT NOT NULL,         -- robots_txt, llms_txt, verification, analytics,
  value TEXT NOT NULL CHECK (json_valid(value)),       -- comments, social, ai, permalinks
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (site_id, key)
) WITHOUT ROWID;

CREATE TABLE post_types (                              -- custom only; post/page/block are built in
  site_id INTEGER NOT NULL, name TEXT NOT NULL,
  label_singular TEXT NOT NULL, label_plural TEXT NOT NULL,
  hierarchical INTEGER NOT NULL DEFAULT 0, public INTEGER NOT NULL DEFAULT 1,
  has_archive INTEGER NOT NULL DEFAULT 1, rewrite_base TEXT NOT NULL,
  supports TEXT NOT NULL DEFAULT '[]', icon TEXT,
  PRIMARY KEY (site_id, name)
) WITHOUT ROWID;

CREATE TABLE taxonomies (                              -- custom only; category/tag are built in
  site_id INTEGER NOT NULL, name TEXT NOT NULL,
  label_singular TEXT NOT NULL, label_plural TEXT NOT NULL,
  hierarchical INTEGER NOT NULL DEFAULT 0, public INTEGER NOT NULL DEFAULT 1,
  rewrite_base TEXT NOT NULL, object_types TEXT NOT NULL DEFAULT '["post"]',
  PRIMARY KEY (site_id, name)
) WITHOUT ROWID;

CREATE TABLE field_groups (                            -- custom fields definitions (ACF-like)
  id INTEGER PRIMARY KEY, site_id INTEGER NOT NULL,
  title TEXT NOT NULL, location TEXT NOT NULL,         -- JSON rules: post_type/template/term
  fields TEXT NOT NULL,                                -- JSON field defs (text, number, select, media, relation, repeater…)
  position INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX field_groups_site ON field_groups(site_id, active, position);

CREATE TABLE posts (
  id INTEGER PRIMARY KEY,
  site_id INTEGER NOT NULL,
  type TEXT NOT NULL DEFAULT 'post',                   -- post | page | block (reusable) | <custom>
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','pending','scheduled','published','private','trash')),
  slug TEXT NOT NULL,
  path TEXT,                                           -- canonical public path, e.g. '/blog/hello-world/'
  parent_id INTEGER, menu_order INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL DEFAULT '', excerpt TEXT,
  content TEXT NOT NULL DEFAULT '{"type":"doc","content":[]}',  -- Tiptap JSON
  content_html TEXT,                                   -- sanitized render cache (built on save)
  content_text TEXT,                                   -- plaintext for analysis/excerpts/FTS
  word_count INTEGER NOT NULL DEFAULT 0,
  author_id INTEGER NOT NULL,
  featured_media_id INTEGER, template TEXT,
  locale TEXT, translation_group INTEGER,              -- multilingual (see open question)
  comment_status TEXT NOT NULL DEFAULT 'closed' CHECK (comment_status IN ('open','closed')),
  comment_count INTEGER NOT NULL DEFAULT 0,
  published_at INTEGER, scheduled_for INTEGER,
  trashed_at INTEGER, status_before_trash TEXT,
  lock_user_id INTEGER, lock_expires_at INTEGER,       -- concurrent-edit lock
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX posts_path   ON posts(site_id, path) WHERE path IS NOT NULL;
CREATE UNIQUE INDEX posts_slug   ON posts(site_id, type, IFNULL(parent_id,0), IFNULL(locale,''), slug);
CREATE INDEX posts_public  ON posts(site_id, type, status, published_at DESC);
CREATE INDEX posts_admin   ON posts(site_id, type, status, updated_at DESC);
CREATE INDEX posts_recent  ON posts(site_id, type, updated_at DESC);              -- "All" tab (0004)
CREATE INDEX posts_author  ON posts(site_id, author_id, status, published_at DESC);
CREATE INDEX posts_tree    ON posts(site_id, parent_id, menu_order);
CREATE INDEX posts_i18n    ON posts(site_id, translation_group) WHERE translation_group IS NOT NULL;
CREATE INDEX posts_sched   ON posts(scheduled_for) WHERE status = 'scheduled';   -- ⚙ cron
CREATE INDEX posts_trashed ON posts(trashed_at)    WHERE status = 'trash';       -- ⚙ cron purge

CREATE TABLE post_meta (                               -- custom field values
  site_id INTEGER NOT NULL, post_id INTEGER NOT NULL,
  meta_key TEXT NOT NULL, meta_value TEXT,
  PRIMARY KEY (site_id, post_id, meta_key)
) WITHOUT ROWID;
CREATE INDEX post_meta_key ON post_meta(site_id, meta_key, meta_value);  -- query posts by field value

CREATE TABLE post_revisions (
  id INTEGER PRIMARY KEY, site_id INTEGER NOT NULL, post_id INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'revision' CHECK (kind IN ('revision','autosave')),
  author_id INTEGER NOT NULL,
  title TEXT, excerpt TEXT, content TEXT NOT NULL,
  seo TEXT, meta TEXT,                                 -- snapshots so restore is complete
  created_at INTEGER NOT NULL
);
CREATE INDEX revisions_post ON post_revisions(site_id, post_id, created_at DESC);
CREATE UNIQUE INDEX revisions_autosave ON post_revisions(site_id, post_id, author_id) WHERE kind = 'autosave';

CREATE TABLE terms (
  id INTEGER PRIMARY KEY, site_id INTEGER NOT NULL,
  taxonomy TEXT NOT NULL,                              -- category | tag | <custom>
  name TEXT NOT NULL, slug TEXT NOT NULL, parent_id INTEGER,
  description TEXT, path TEXT NOT NULL,                -- '/category/news/world/'
  post_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX terms_slug ON terms(site_id, taxonomy, slug);
CREATE UNIQUE INDEX terms_path ON terms(site_id, path);
CREATE INDEX terms_tree ON terms(site_id, taxonomy, parent_id);

CREATE TABLE post_terms (                              -- denormalized for index-only archive queries
  site_id INTEGER NOT NULL, term_id INTEGER NOT NULL, post_id INTEGER NOT NULL,
  is_public INTEGER NOT NULL DEFAULT 0,                -- = post is published
  sort_at INTEGER,                                     -- = post.published_at
  PRIMARY KEY (site_id, term_id, post_id)
) WITHOUT ROWID;
CREATE INDEX post_terms_archive ON post_terms(site_id, term_id, is_public, sort_at DESC);
CREATE INDEX post_terms_post    ON post_terms(site_id, post_id, term_id);

CREATE TABLE media (
  id INTEGER PRIMARY KEY, site_id INTEGER NOT NULL,
  storage_key TEXT NOT NULL,                           -- key of the original: 's/<site>/2026/12/<rand>/<name>.<ext>'
  filename TEXT NOT NULL, mime TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('image','video','audio','file')),
  width INTEGER, height INTEGER, bytes INTEGER NOT NULL,
  variants TEXT NOT NULL DEFAULT '[]',                 -- [{w,fmt,key,bytes}]
  lqip TEXT,                                           -- tiny blurred placeholder / dominant color
  alt TEXT, caption TEXT, title TEXT, credit TEXT,
  uploaded_by INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX media_recent ON media(site_id, created_at DESC);
CREATE INDEX media_kind   ON media(site_id, kind, created_at DESC);

CREATE TABLE menus (
  id INTEGER PRIMARY KEY, site_id INTEGER NOT NULL,
  name TEXT NOT NULL, location TEXT, updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX menus_location ON menus(site_id, location) WHERE location IS NOT NULL;

CREATE TABLE menu_items (
  id INTEGER PRIMARY KEY, site_id INTEGER NOT NULL, menu_id INTEGER NOT NULL,
  parent_id INTEGER, position INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('custom','post','term','archive','home')),
  object_id INTEGER, label TEXT, url TEXT, target TEXT, rel TEXT, css_class TEXT
);
CREATE INDEX menu_items_tree ON menu_items(site_id, menu_id, parent_id, position);

-- Header / footer / sidebar / hook layouts (builder data). See §6.14.
CREATE TABLE theme_parts (
  id INTEGER PRIMARY KEY, site_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('header','footer','sidebar','hook')),
  name TEXT NOT NULL,
  data TEXT NOT NULL CHECK (json_valid(data)),         -- header/footer: {desktop:{rows}, mobile:{rows}, options}
                                                       -- sidebar/hook: block document (same JSON as the editor)
  conditions TEXT NOT NULL DEFAULT '{"all":true}' CHECK (json_valid(conditions)),
                                                       -- include/exclude: post types, ids, terms, templates, home, 404…
  hook TEXT,                                           -- for kind='hook': before_header, after_content, before_footer…
  priority INTEGER NOT NULL DEFAULT 10,
  active INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);
CREATE INDEX theme_parts_kind ON theme_parts(site_id, kind, active, priority);

CREATE TABLE redirects (
  id INTEGER PRIMARY KEY, site_id INTEGER NOT NULL,
  source TEXT NOT NULL,
  match TEXT NOT NULL DEFAULT 'exact' CHECK (match IN ('exact','prefix','regex')),
  target TEXT,                                         -- NULL for 410
  status INTEGER NOT NULL DEFAULT 301 CHECK (status IN (301,302,307,308,410)),
  origin TEXT NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual','slug_change','import','404')),
  active INTEGER NOT NULL DEFAULT 1,
  hits INTEGER NOT NULL DEFAULT 0, last_hit_at INTEGER, -- sampled, never per-request writes
  note TEXT, created_by INTEGER, created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX redirects_exact ON redirects(site_id, source) WHERE match = 'exact';
CREATE INDEX redirects_site ON redirects(site_id, active, match);

CREATE TABLE not_found_log (
  site_id INTEGER NOT NULL, path TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 1, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
  last_referrer TEXT, redirect_id INTEGER,
  PRIMARY KEY (site_id, path)
) WITHOUT ROWID;
CREATE INDEX nf_top    ON not_found_log(site_id, hits DESC);
CREATE INDEX nf_recent ON not_found_log(site_id, last_seen DESC);

CREATE TABLE seo_meta (
  site_id INTEGER NOT NULL,
  object_type TEXT NOT NULL CHECK (object_type IN ('post','term','author','archive','home','search')),
  object_id INTEGER NOT NULL DEFAULT 0,
  title TEXT, description TEXT,
  focus_keywords TEXT,                                 -- JSON ["kw1","kw2"]
  canonical TEXT,
  robots TEXT,                                         -- JSON {index,follow,max_snippet,max_image_preview,max_video_preview,noarchive}
  og TEXT, twitter TEXT,                               -- JSON {title,description,image_id}
  breadcrumb_title TEXT, primary_term_id INTEGER, cornerstone INTEGER NOT NULL DEFAULT 0,
  schema_type TEXT,                                    -- Article | BlogPosting | NewsArticle | WebPage | Product…
  analysis TEXT,                                       -- JSON last score/readability (computed in browser)
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (site_id, object_type, object_id)
) WITHOUT ROWID;

CREATE TABLE schema_blocks (                           -- extra/custom JSON-LD
  id INTEGER PRIMARY KEY, site_id INTEGER NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('site','post','post_type','term')),
  target TEXT,                                         -- post id / type name / term id
  schema_type TEXT NOT NULL,                           -- Organization, LocalBusiness, Product, VideoObject, FAQPage, Custom…
  data TEXT NOT NULL CHECK (json_valid(data)),
  active INTEGER NOT NULL DEFAULT 1, position INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX schema_blocks_target ON schema_blocks(site_id, scope, target);

CREATE TABLE comments (
  id INTEGER PRIMARY KEY, site_id INTEGER NOT NULL, post_id INTEGER NOT NULL, parent_id INTEGER,
  author_name TEXT NOT NULL, author_email_hash TEXT, author_url TEXT, user_id INTEGER,
  body TEXT NOT NULL,                                  -- plain text, escaped at render
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','spam','trash')),
  ip_hash TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX comments_post  ON comments(site_id, post_id, status, created_at);
CREATE INDEX comments_queue ON comments(site_id, status, created_at DESC);

CREATE TABLE links (                                   -- broken link checker
  site_id INTEGER NOT NULL, post_id INTEGER NOT NULL, url_hash TEXT NOT NULL,
  url TEXT NOT NULL, is_internal INTEGER NOT NULL,
  http_status INTEGER, error TEXT, checked_at INTEGER, next_check_at INTEGER NOT NULL,
  PRIMARY KEY (site_id, post_id, url_hash)
) WITHOUT ROWID;
CREATE INDEX links_due    ON links(next_check_at);                -- ⚙ cron
CREATE INDEX links_broken ON links(site_id, http_status);

CREATE TABLE render_queue (                            -- fallback when Queues budget is exhausted
  site_id INTEGER NOT NULL, task TEXT NOT NULL,        -- 'sitemap:posts:3', 'feed:category:12', 'indexnow'…
  enqueued_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, task)
) WITHOUT ROWID;
CREATE INDEX render_queue_age ON render_queue(enqueued_at);                       -- ⚙ cron

CREATE TABLE indexnow_queue (
  site_id INTEGER NOT NULL, url TEXT NOT NULL, enqueued_at INTEGER NOT NULL,
  PRIMARY KEY (site_id, url)
) WITHOUT ROWID;

CREATE TABLE backups (
  id INTEGER PRIMARY KEY, site_id INTEGER NOT NULL,
  r2_prefix TEXT NOT NULL, status TEXT NOT NULL, cursor TEXT,
  bytes INTEGER NOT NULL DEFAULT 0, started_at INTEGER NOT NULL, finished_at INTEGER
);
CREATE INDEX backups_site ON backups(site_id, started_at DESC);

CREATE TABLE imports (
  id INTEGER PRIMARY KEY, site_id INTEGER NOT NULL,
  source TEXT NOT NULL DEFAULT 'wxr', status TEXT NOT NULL,
  stats TEXT, created_by INTEGER, created_at INTEGER NOT NULL, finished_at INTEGER
);

-- Full-text search: one FTS5 table for all sites, scoped by a token column.
-- Query: posts_fts MATCH 'scope:s12 AND (title:foo* OR body:foo*)'  → only that site's rows are touched.
CREATE VIRTUAL TABLE posts_fts USING fts5(
  scope,                                               -- 's<site_id> t<type>' tokens
  title, body,
  content = '', contentless_delete = 1,                -- rowid = posts.id; no duplicate text storage
  tokenize = 'porter unicode61 remove_diacritics 2',
  prefix = '2 3'
);
```

Notes:

- Reusable blocks are `posts.type='block'` (like WordPress `wp_block`), referenced from content by id.
- FTS rows are written in the same `batch()` as the post update (no triggers needed with contentless tables). Only published posts are indexed for public search; admin search uses `posts_admin` + title prefix.
- Imported WordPress IDs/URLs are stored in `post_meta` (`_wp_id`, `_wp_url`) and generate `redirects` rows with `origin='import'`.

### 4.3 KV layout (`CONFIG`)

- `host:<hostname>` → `{ siteId }` (written only when domains change)
- `site:<id>` → `{ handle, shard, theme, locale, tz, primaryHost, trailingSlash, flags }` (written only when site settings change)
- **No versions in KV.** Publishing, scheduled publishing, comments and imports perform **zero** KV writes.

### 4.4 R2 layout

- `STORE` (private): `sites/<id>/html/<path>/index.html`, `sites/<id>/sitemaps/*.xml`, `sites/<id>/feeds/*`, `sites/<id>/redirects.json`, `sites/<id>/llms.txt`, `backups/<date>/<site>/<table>-<n>.ndjson`
- `MEDIA` (public via `MEDIA_HOST`): `s/<site>/<yyyy>/<mm>/<rand>/<name>-<w>.avif|.webp` beside `<name>.<ext>` (original); `<rand>` is 64 random bits, `<name>` the slugified filename (image SEO); bytes are sniffed (allow-list, no SVG/HTML) — keys are never rewritten, so `Cache-Control: public, max-age=31536000, immutable`.

---

## 5. Multi-tenancy enforcement (no cross-site leaks)

1. **Only `db/dal/*` can touch D1.** Biome `noRestrictedImports` forbids importing the raw client anywhere else.
2. DAL entry point is `forSite(env, site)` → returns repositories whose every statement binds `site_id` (never `WHERE id = ?` alone — always `WHERE site_id = ? AND id = ?`). Updates/deletes assert `meta.changes` and throw on 0 rows when a row was expected.
3. Request context carries `site` (resolved from Host for public, from the `X-MP-Site` header + `memberships` check for admin). RBAC capability check happens before the DAL is constructed.
4. R2 keys always built by a helper that prefixes `sites/<id>/` / `s/<id>/`; media ids are verified against `site_id` before any R2 op.
5. **Tests** (`tests/worker/tenancy.*.test.ts`): seed sites A and B; for every DAL method and every admin endpoint, prove that A's session/context cannot read, list, update, delete, attach terms/media, restore revisions, or search B's data; FTS queries can't return B's rows; public host A can't render B's paths; cache keys can't collide across hosts. A schema test reads `sqlite_schema` and `pragma_index_info` and asserts that every content table has `site_id`, and that the first column of every index and `WITHOUT ROWID` primary key is `site_id`, except for the four named entries in `CRON_INDEX_ALLOWLIST`. Adding a new unscoped index fails CI until someone allowlists it in review. A companion test asserts that allowlisted indexes are only referenced from `worker/src/cron/**` (system DAL).

---

## 6. Feature notes that depend on the limits

6.1 **Roles/capabilities** — WordPress model: Super Admin (all sites, site CRUD, domains, users) › Admin › Editor (all content) › Author (own posts, publish, upload) › Contributor (own drafts, no publish/upload). A capability map is shared between Worker and admin UI.

6.2 **Autosave** — every 5 s to IndexedDB in the browser; to the server only when content changed and at most every 60 s (upsert of a single `autosave` row per post+user).

6.3 **SEO analysis** — runs entirely in the browser (Web Worker) using `@masterpress/shared/seo/analysis` on the output of the same walker the server publishes with; the score is saved with the post. Internal link suggestions = one FTS5 query (`/api/v1/site/seo/link-suggestions`) on demand.

6.4 **404 monitor** — no write per 404: an in-isolate counter batches paths and flushes at most once per 60 s per isolate via `waitUntil` (upsert, `hits = hits + n`), with a hard daily cap on 404 writes. Scanner traffic never reaches the Worker in the first place (§6.13); the in-Worker list is only a backstop for `workers.dev` and zones where the rules aren't installed.

6.5 _(removed: there's no KV write guard any more, since versions live in D1; see §1.3)_

6.6 **Search** — `/search?q=&type=&page=` is server-rendered (no JS): one FTS5 query ranked inside FTS5 (BM25, title ×10 over body) plus one capped count, in the same batch as the page. The ranked page drives the join to `posts` (by primary key). Cached in the edge cache under one canonical key per (q, type, page) with the site's `cv`; never stored in R2. Noindexed by default (rev 6).

6.7 **Comments** (off by default) — when enabled on a post, the Turnstile script is loaded **only on that page**; POST `/_mp/comment` verifies Turnstile (1 subrequest), stores as pending; approval re-renders the post.

6.8 **Speculation Rules** — prefetch with `eagerness: "conservative"` by default (each prefetch is a Worker request, so we don't use `moderate`/prerender by default; configurable). View Transitions via CSS `@view-transition { navigation: auto; }`, no JS.

6.9 **Importer** — WXR parsed in the browser (Web Worker), planned and converted to editor documents there, posted in bounded batches (terms 150, posts ≤ 20 / ≤ 192 KB of content, menus 5 per request). Remote media: the Worker fetches the original from the old site through a guarded proxy (CORS-free), the browser optimizes it and uploads it like a normal upload. A 1,000-image import costs ~2,000 Worker requests. An `import_map` makes re-runs resume instead of duplicating (rev 6).

6.10 **Backups** — a resumable export, one bounded step at a time (keyset pages, ≤ 384 KB per step) to NDJSON part objects in R2, driven by the admin page while it is open and by the 5-minute tick otherwise (rev 6). Docs cover D1 Time Travel (7 days on Free) and `wrangler d1 export --compatibility sqlite3_cli_only` for FTS-containing DBs (that dump loads into the SQLite CLI only, not back into D1).

6.11 **Security headers** — public: strict CSP built at render (hashes for inline critical CSS and speculation rules; `img-src` media host; Turnstile/Web Analytics origins added only when enabled), HSTS, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, `frame-ancestors`. Admin: `__Host-` session cookie (HttpOnly, Secure, SameSite=Strict) + Origin check + required `X-MP-Request` header on mutations (CSRF), `Cache-Control: no-store`.

6.12 **HTML caching headers** — edge entries stored with long `s-maxage` (invalidated by version); browsers get `Cache-Control: public, max-age=60, stale-while-revalidate=600` + `ETag` (configurable). A short browser max-age saves Worker requests on back/forward navigation and repeat views.

6.13 **Edge protection before the Worker (WAF, free tier).** WAF rules run before Workers on custom domains, so blocked requests **don't use the 100k request budget**. Free plan per zone: 5 custom rules + 1 rate-limiting rule (IP-based, 10 s period, 10 s block). Regex (`matches`) is not available on Free, so rules use `starts_with` / `ends_with` / `contains` / `in {}`. Every rule is scoped with `http.host in {<masterPress hostnames on this zone>}` so other apps on the same zone are unaffected.

| #     | Rule (action)                                                                      | Expression (abridged)                                                                                                                                                                                                                                                                                                                           |
| ----- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1    | **Block scanners** (segment-exact, so slugs like `/wp-admin-tips/` stay reachable) | `ends_with(path,".php")` (masterPress serves no PHP), `starts_with(path,"/wp-admin")`, `/xmlrpc`, `/.env`, `/.git`, `/.aws`, `/cgi-bin`, `/phpmyadmin`, `/vendor/phpunit`, `ends_with(path,".asp")`/`".aspx"`/`".jsp"`. **Not blocked:** `/wp-content/uploads/*`, which an imported WordPress site needs so old image URLs 301 to the new media |
| C2    | **Block unexpected methods/POSTs**                                                 | method not in `{GET HEAD POST OPTIONS}`, or `POST` to a public host whose path isn't `/_mp/comment`                                                                                                                                                                                                                                             |
| C3    | **Block empty / obviously fake user agents**                                       | `http.user_agent eq ""` or a short list of known attack-tool UAs                                                                                                                                                                                                                                                                                |
| C4–C5 | reserved for you                                                                   |                                                                                                                                                                                                                                                                                                                                                 |
| R1    | **Rate limit** (the single free rule)                                              | `ends_with(path,"/search")` (covers `/xx/search`) or `starts_with(path,"/_mp/comment")` or `starts_with(path,"/api/v1/auth/")`. Free-plan rate-limit expressions may only use the URI path, so this is path-only (auth paths exist only on the admin host anyway): **> 10 requests / 10 s per IP → block 10 s**                                 |

Install: `scripts/waf.ts` (also offered when you attach a domain) applies these idempotently through the Rulesets API (`http_request_firewall_custom` + `http_ratelimit` phase entrypoints). It needs the optional API token with _Zone WAF: Edit_; without one, the README has copy-paste expressions. Bot Fight Mode (free toggle) is documented as optional. It's not enabled by default, because it can't be skipped per path and may challenge legitimate tools. The in-Worker scanner list and the D1 `auth_throttle` stay as a backstop (for `workers.dev` and zones without the rules).

6.14 **Theme system: "Atlas" builder theme (Kadence-style feature set, our own implementation)**

_Customizer (global, per site):_

- **Colors:** 9-slot palette with light and dark variants, plus link and button colors.
- **Typography:** body and heading fonts from a bundled set of self-hosted woff2 fonts or system stacks, with size scale, weights and line height.
- **Layout:** container, content, narrow and sidebar widths; spacing scale; border radius.
- **Buttons and forms.**
- **Per-context layouts** for each post type, archive, search and 404:
  - content style (normal, narrow, full-width, boxed) and sidebar (none, left, right, plus which one)
  - title area (in content or above, with optional background image), breadcrumbs on/off
  - meta items and their order (author, date, updated, terms, reading time, comments)
  - featured image placement, author box, related posts, prev/next
  - archive card layout (grid or list, columns, excerpt length)

_Header builder (desktop and mobile edited independently):_

- **Structure:** 3 rows (top, main, bottom) × 5 slots (left, center-left, center, center-right, right).
- **Elements** (drag and drop): logo/site identity, primary nav, secondary nav, search (inline form or icon → popover form), button ×2, HTML/text (block content), social icons, divider, contact info, widget area, language switcher (hreflang-aware), mobile toggle and mobile nav.
- **Row options:** height, background, border, contained or full width, per-device visibility.
- **Header options:**
  - sticky row, using CSS `position: sticky`
  - transparent header, by conditions (e.g. home page only)
  - shrink on scroll, using CSS scroll-driven animations as progressive enhancement
- **No JavaScript:**
  - desktop dropdowns use `:hover` and `:focus-within`
  - mobile submenus use `<details>`
  - the off-canvas mobile drawer uses the HTML `popover` attribute and a `popovertarget` button

_Footer builder:_

- **Structure:** 3 rows × 1–6 columns with layout presets (equal, 2:1, 1:2, 1:1:2, …) and per-breakpoint stacking.
- **Elements:** widget areas 1–6, footer nav, copyright with tokens `{year}` / `{site_title}`, social icons, HTML, logo.

_Sidebars:_

- **Content:** unlimited named sidebars. Each is a block document built from the same editor blocks, plus dynamic blocks: recent posts, related posts, categories, tag cloud, search form, menu, social, author box, sticky TOC.
- **Assignment:** by conditions, with a per-post override.
- **Sticky:** sticky sidebar via CSS.

_Hooks (similar to Kadence's "Elements"):_ inject block content at named points (before header, after title, before content, after content, before footer) with include/exclude conditions. Example: a CTA after every post in category X.

_Conditional parts:_ several headers, footers or sidebars can exist; the most specific condition wins, with ties broken by `priority`.

_Per-post overrides_ (post_meta `_mp_layout`): hide header, footer, title or sidebar; transparent header; content width; sidebar choice.

_Storage:_ layouts in `theme_parts`, customizer values in `settings` (`theme.atlas`). Saving any of these bumps `gen` once.

_Live preview at zero Worker cost:_ the theme package is isomorphic (no Worker APIs), so the admin builder renders the preview iframe **in the browser** with the same code and a one-time sample-data fetch. Dragging an element costs no requests; only Save does.

_Render performance:_ on save, static parts of headers, footers and sidebars are pre-rendered into HTML fragments and cached in R2 and isolate memory. Per page, only these are rendered:

- `aria-current` on the active menu item (placeholder replacement)
- the language-switcher URL
- dynamic blocks such as "Recent posts", which record their listing dependencies (§1.3)

Customizer output is a ~1–2 KB block of CSS variables inlined with critical CSS. The shared base stylesheet is one hashed static file.

_Starter presets (the "2 starter themes"):_ **Blog** has logo left / nav right, a right sidebar (search, recent posts, categories) and a 3-column footer. **Business** has a top bar (contact + social), a transparent header with a CTA button on the home page, full-width pages and a 4-column footer. One click applies a preset's layouts, customizer settings and demo menus. Presets are plain JSON, so more can be added without code.

_Theme tests:_ no `<script>` in output except the speculation-rules JSON, the JSON-LD graph (`application/ld+json`, inert data) and opt-in Turnstile/analytics; every `<img>` has width and height; fixed header row heights (CLS ≈ 0); keyboard navigation and focus order of menus and the drawer (Playwright + axe); Lighthouse CI on both presets.

_Out of scope:_ e-commerce/cart elements.

---

## 7. Build phases & exit criteria

| Phase | Scope                                                                                                                                                                                                                                                                                                                                            | Exit tests                                                                                                                                                                                                                        |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | Monorepo, wrangler.jsonc, migrations, site resolution + D1 version revalidation, DAL + tenancy, passkey auth, sessions, RBAC (`memberships`), setup script, WAF script, superadmin sites/domains/users. **CPU benchmark harness**: the single-pass content walker/renderer and save path built first and benchmarked on 500–15,000-word fixtures | tenancy suite + schema index-rule test, auth/RBAC suite, resolver/version tests (monotonic `>=`, refresh de-dup, no loop), **publish CPU p99 ≤ 5 ms @ 5k words** (else queue-render becomes default), `wrangler deploy --dry-run` |
| 2     | Posts/pages/CPT/fields/taxonomies, revisions/autosave/trash/schedule, media pipeline, admin editor                                                                                                                                                                                                                                               | DAL + API tests, browser image-encode unit tests, Playwright editor flow                                                                                                                                                          |
| 3     | Atlas theme + presets, header/footer/sidebar/hook builder + customizer UI with in-browser preview, render pipeline, edge cache + R2 + SWR, dependency tracking, publish flow + queue-render fallback, menus                                                                                                                                      | pipeline tests (no _awaited_ D1 call on a cache hit — asserted via binding spies), dependency tests (publishing a post marks exactly the right pages stale), theme a11y/no-JS tests, Lighthouse CI                                |
| 4     | SEO: meta/robots/canonical, SERP preview, analyzer, JSON-LD graph, OG/X, sitemaps, robots/llms, hreflang, IndexNow, redirects, 404 monitor                                                                                                                                                                                                       | schema validation tests against schema.org shapes, sitemap XSD validation, redirect matrix tests                                                                                                                                  |
| 5     | Importer, FTS search, feeds, backups, cron/queue, usage dashboard, broken links, AI helper (off)                                                                                                                                                                                                                                                 | feed validation, cron tick CPU/subrequest budget tests, importer fixtures (real WXR samples)                                                                                                                                      |
| 6     | Perf audit, security review, docs, seed data                                                                                                                                                                                                                                                                                                     | Lighthouse 100 mobile, CSP/headers tests, full README walkthrough on a clean account                                                                                                                                              |

---

## 8. Decisions and open questions

Decided (2026-12-10):

- **Auth:** ~~passkeys only~~ → rev 9: email + password, passkeys optional. Recovery = superadmin-issued invite link (`pnpm invite`).
- **Multilingual:** languages live inside one site under `/xx/` path prefixes (default locale unprefixed); posts in different languages are linked by `translation_group` for hreflang.
- **Cron:** every 5 minutes (`*/5 * * * *`) + nightly (`17 3 * * *`).
- **Propagation:** ≤ ~30 s via D1 versions, no KV (rev 2).

Still open (not blocking; config only):

1. Domains: which hostnames are the admin host and the media host? (`ADMIN_HOST` / `MEDIA_HOST` vars in `wrangler.jsonc`.)
2. Optional Cloudflare API token (Account Analytics: Read; Workers Routes: Edit; Zone WAF: Edit). Everything works without it; the usage page, domain automation and `pnpm waf` need it.

---

## Revision log

- **rev 2 (2026-12-10)** — review fixes:
  1. Cache freshness check uses monotonic `>=`, with refresh de-duplication.
  2. Listing dependency tracking (`deps` per page, `lv` scopes per type/term) so dynamic parts on single pages stay current.
  3. Tenancy index fixes: `post_meta`/`post_terms` PKs and the autosave index now start with `site_id`; roles moved to control-DB `memberships`; explicit 4-entry cron allowlist.
  4. WAF custom rules and rate limiting in front of the Worker.
  5. Content versions moved from KV to D1 with background revalidation (KV guard removed); importer and bulk operations bump versions once.
  6. Publish CPU strategy (single-pass walker, no minify pass), benchmark gate moved to Phase 1, queue-render fallback.
  7. Theme changed to the Atlas builder theme (header/footer/sidebar/hooks builder + customizer) with Blog and Business presets.
- **rev 3 (2026-12-10)** — approved: passkeys only, `/xx/` path-prefix multilingual, 5-minute cron.
- **rev 4 (2026-12-11)** — Phase 3 implementation notes:
  1. **No trailing slash** on canonical URLs, for every site (the per-site setting was dropped): one URL shape
     means one cache key and one R2 object per page. `/x/` 301s to `/x`.
  2. Redirects resolve in the render batch (only on misses), not from an R2-compiled map.
  3. Renders that are stored read from the D1 primary (`first-primary`).
  4. Refresh de-duplication is keyed by page and target content version.
  5. Admin HTML blocks (header/footer elements, widgets, hooks) are stored as editor JSON plus walker-rendered
     HTML; the server always re-renders them, so client-sent HTML is never trusted.
  6. Theme CSS is one hashed static asset (`/_mp/t/atlas.<hash>.css`, immutable, free to serve) plus a small
     inline critical block (customizer variables + layout), allowed by its CSP hash.
  7. Public CSP adds `connect-src 'self'` (no page script can run; it lets audit tools fetch `/robots.txt`).
     A minimal `/robots.txt` is served without D1; Phase 4 adds the sitemap line.
  8. Local media: when `MEDIA_HOST` is a `*.localhost` name outside production, media URLs are `/_mp/media/<key>`,
     served from R2 by the Worker on any host (production serves `MEDIA_HOST` from R2 directly).
  9. Lighthouse (mobile, simulated throttling) scores 100/100/100/100 on both presets in `pnpm e2e`.
- **rev 5 (2026-12-11)** — Phase 4 (SEO) implementation notes:
  1. **Head:** one builder (`worker/src/seo/head.ts`) produces title (templates with `%title% %sep% %sitename%
%tagline% %page% %query%`), description, robots, canonical, hreflang (+ `x-default`), Open Graph, X cards,
     verification tags (home page only) and the JSON-LD `@graph` (WebSite + SearchAction, Organization/Person,
     WebPage subtype, primary image, BreadcrumbList, Article subtype + author, FAQPage, VideoObject, ItemList).
     404s get no canonical and no graph; search and 404 are `noindex`.
  2. **Structured data is extracted at save time** (FAQ pairs, videos, images → `_mp_struct` post meta), so
     rendering never re-walks content. `_`-prefixed meta is internal: never returned to or accepted from the editor.
  3. **Crawler documents** (`/robots.txt`, `/llms.txt`, `/sitemap.xml`, `/sitemap-<type>-<n>.xml`,
     `/sitemap-tax-<tax>-<n>.xml`, `/sitemap-authors.xml`, the IndexNow key file) go through the same
     edge → R2 → render pipeline as pages, stored under `sites/<id>/docs<path>` with their content type and
     the same dependency stamps. Sitemaps hold 2,000 URLs per file (one indexed range query each) and list only
     indexable URLs (not `noindex`, canonical = self).
  4. **New `tax:<taxonomy>` listing scope**, bumped when a term's SEO changes, so taxonomy sitemaps go stale
     without touching every page.
  5. **IndexNow** URLs are queued in the save batch and sent at the **start** of the 5-minute cron (one POST per
     site, ≤ 3 sites and 1,000 URLs per tick), production only. 429/5xx keep the queue; other 4xx drop it.
  6. **Redirects:** exact → longest prefix → regex (id order, ≤ 200 per site, unsafe patterns rejected at save;
     compiled per isolate keyed by the config version). They never shadow published content. Saving rejects
     loops, self-targets, duplicates and sources that a published post or term uses.
  7. **404 monitor and redirect hits** are counted in memory and flushed at most once a minute
     (≤ 30 statements per flush, ≤ 1,500 writes per isolate per day, ≤ 200 paths per site); the nightly job
     drops 404s unseen for 90 days.
  8. **SERP preview** measures title and description in the result font (canvas, with a glyph-width fallback)
     and truncates at 600 px / 920 px. Authors get the title templates from `GET /seo/snippet`
     (`seo.edit_post`); everything else under `/seo/*` and `/redirects*` needs `seo.manage` (Editor and up).
  9. Exit tests: sitemap XSD validation (sitemaps.org 0.9 + Google image 1.1, libxml2) on generated and live
     output; JSON-LD checked against a schema.org 29.4 vocabulary subset (types, domains, ranges, `@id` links)
     plus Google's required properties; a redirect matrix (unit and live). Lighthouse stays 100/100/100/100.
  10. Known gap: editing a media item's alt text does not refresh pages that show it as a featured or share
      image until their next change (planned with the Phase 5 broken-links job).
- **rev 6 (2026-12-12)** — Phase 5 (tools) implementation notes:
  1. **Cron dispatcher:** every binding call and fetch in a tick is metered (`cron/budget.ts`); a unit of work
     starts only if its worst-case cost still fits the tick budget (40 D1 queries, 40 fetches, 800 service
     calls, under the platform's 50/50/1,000). Order: scheduled publishes, IndexNow, renders, link checks,
     backup steps. What does not fit is deferred (counted as `cron.deferred`). Budget tests drive full
     ticks over many sites and ten shards.
  2. **Feeds:** RSS 2.0, Atom 1.0 and JSON Feed 1.1 for the site, terms, authors and post-type archives,
     through the document pipeline (edge → R2 → render) with listing dependencies, so publishing a post
     marks exactly the affected feeds stale. Options (on/off, items, full text) live in SEO settings.
  3. **Backups:** resumable NDJSON in `STORE` (`backups/<site>/<started>-<id>/part-NNNNN.ndjson`), keyset pages on the same
     indexes as the content queries, compare-and-set cursor so racing steps are harmless, newest 7 kept.
     Derived data (FTS, link checks, queues) is rebuilt, not exported.
  4. **Broken links:** saves keep a per-post link inventory. Internal links are resolved against D1 the way
     the renderer resolves paths (one batch per shard, no HTTP); external links get one `HEAD` (GET when
     refused), redirects not followed, generic user agent, metered against the tick budget. Healthy links
     are rechecked weekly, failures daily. Editing a media item (e.g. its alt text) now re-renders the
     pages that show it as a featured or share image (closing the rev 5 known gap).
  5. **Usage:** background work is self-measured in `usage_daily` (one upsert per tick or queue batch, never
     per page view; 90 days kept); D1 sizes come from query metadata. Account-wide analytics are optional
     (GraphQL Analytics API with `CF_API_TOKEN`, cached 5 minutes in the Cache API, no KV writes).
  6. **Importer:** see §6.9. Server endpoints under `/api/v1/site/imports` (cap `import.run`) walk at most
     256 KB of content per request; an oversize post is stored as a draft with a warning. Each post's
     insert, terms, SEO, structured data, FTS row, links, map row and old-permalink redirect go in one
     batch; old upload URLs get exact redirects to the new media. No version bump until `finish`, which
     recounts terms and bumps the render generation once. Media proxy: http(s) on 80/443 only, no
     credentials in URLs, private and internal hosts blocked, redirects followed manually (≤ 4, each
     re-checked), 20 MB cap while streaming.
  7. **Search:** see §6.6. Fix: the old query let SQLite walk every post of the site and probe the FTS
     results; a `CROSS JOIN` makes the ranked page the outer loop (also for internal-link suggestions),
     guarded by a query-plan test.
  8. **AI helper (off by default):** only when the `AI` binding is configured. Suggests SEO title and
     description, or an excerpt; nothing is saved by the helper. Default model `@cf/zai-org/glm-4.7-flash`
     (available on the Free plan; `AI_MODEL` overrides). A network-wide daily cap (`AI_DAILY_LIMIT`,
     default 50) is counted in `usage_daily` before the model is called, so bursts cannot overrun it. The
     post text is truncated to 6,000 characters and delimited in the prompt; output is length-limited.
  9. Exit tests: feed validation (RSS/Atom structure and JSON Feed shape, caching and invalidation), cron
     tick budget tests (D1 queries, fetches and service calls per tick), importer fixtures from the real
     WordPress theme unit test and accessibility test exports (parser, conversion, end-to-end import,
     Tiptap schema round-trip, query plans), and a browser e2e of the import, search, feeds, backups, links
     and usage pages.
  10. Known gaps: migrations are applied only to `DB` by the setup script, not to extra shards `DB_2…`
      (Phase 6); imported comments are counted but not imported (comments are off by default).

### Rev 7 notes (Phase 6)

1. Extra content databases work end to end. `pnpm shard add` creates `masterpress-<n>`, binds it as
   `DB_<n>` (the free plan allows ten databases) and migrates it; `pnpm bootstrap` migrates every bound
   database and fills in the ids of ones added with `--local`. A site's database is chosen when it is
   created (Network › Create a site, `GET /api/v1/network/shards` lists sizes and site counts); sites are
   never moved. Fixed on the way: a new site's domain row was written to its content database instead of
   the control database, and a user's new display name never reached the `authors` rows behind bylines (it
   now updates every database and bumps the generation of each affected site). A test runs a whole site on
   `DB_2`: import, public pages, admin API, monitor flush, cron publish and link check, backup, rename,
   and isolation from `DB`.
2. Security review. Passkey ceremonies, sessions, tenancy, rendering and uploads held up; fixed on the way:
   admin and API responses now carry an inert CSP (`default-src 'none'; frame-ancestors 'none'; sandbox`),
   a permissions policy and HSTS in production, and so do feeds, sitemaps and text files; the unknown-host
   404 gets the same headers; the link checker and import proxy refuse non-HTTP schemes, single-label and
   trailing-dot hosts, CGNAT, benchmark and multicast ranges; the proxy never passes SVG through as an
   image; sign-out is audited. `tests/worker/headers.test.ts` checks every kind of response in both modes.
3. Performance. A page render on a cache miss is under 0.6 ms p99 for every page type. The first `Intl`
   call in a process costs about 10 ms, the whole request budget, so the Worker makes one in global scope,
   which runs at start-up under its own limit. The Worker bundle went from 2.5 MB to 1.7 MB: the namespace
   import of Zod lets the bundler drop its locales, and production code no longer imports Drizzle (now only
   behind the Phase 1 DAL used by tests). The admin entry is 80 KB gzip with everything else lazy, and a
   test holds both budgets. Details and commands: `docs/PERF.md`.
4. Demo content and Lighthouse. Two original sites as WordPress exports (`seed/`), imported by a Worker test
   and through the admin in the e2e. Lighthouse now gates on 100 in every category on 15 pages, which found
   a footer contrast bug (fixed), and a race in Menus where changing a location before the menu loaded could
   save over the wrong menu (fields now wait for the load).
5. Deploy walkthrough. `tests/scripts/deploy.test.ts` runs `pnpm bootstrap` against a fake wrangler that
   behaves like an empty account, then like the same account on a re-run: resources, order (migrations →
   deploy → secret → invite), ids in `wrangler.jsonc`, the secret only ever on stdin, the invite's hash in
   the database matching the printed link, a locally added shard, and refusing early when not logged in.
   It also covers `pnpm migrate` and `pnpm recover`. The real-account run is still the last check.
6. Recovery after a D1 Time Travel restore. A restore moves version counters back while edge, R2, KV and
   isolates keep newer state, so pages made after the restore point looked fresh indefinitely. Two
   changes: `pnpm recover` moves each site's counters to a clock-derived value (above anything issued
   before, since the free plan allows far less than one write per millisecond) and rewrites the `host:`
   and `site:` keys in KV from the restored database; and `mergeVersions` now takes listing counters from
   the newer render generation instead of the per-scope max, which is equivalent in normal operation but
   lets isolates drop counters from before the restore. `tests/worker/recover.test.ts` reproduces the
   problem on real bindings and fails if either change is removed.

### Rev 8 notes (MCP)

1. masterPress is an MCP server at `POST /mcp` on the admin host, for AI apps (`docs/MCP.md`). Dual-era: the
   stateless 2026-07-28 protocol (per-request `_meta`, `Mcp-Method`/`Mcp-Name` headers checked against the
   body, `server/discover`) and the `initialize`-based 2025-03-26 … 2025-11-25 ones. JSON responses only, no
   SSE and no sessions, so one request is one Worker invocation and nothing is held between them.
2. The Worker is its own OAuth 2.1 authorization server (`worker/src/oauth/`, control tables in
   `migrations/0008_oauth.sql`): RFC 8414 and RFC 9728 metadata, Client ID Metadata Documents (fetched with the
   link checker's address guards, cached a day) and RFC 7591 registration for older clients, authorization
   code + PKCE S256 only, RFC 8707 audience binding, RFC 9207 `iss`, rotating refresh tokens with replay
   detection, RFC 7009 revocation. The consent page is an admin route behind a signed-in session. Only hashes are stored; the nightly cron prunes expired rows.
3. Tools (`worker/src/mcp/tools.ts`) are thin clients of the admin API, dispatched in-process as the
   token's user. A module-private `WeakMap` keyed by the `Request` object carries the principal, so it cannot
   be forged from the network; `csrf` lets such requests through only to `/api/v1/site/*` and
   `/api/v1/auth/me`, and only reads for a read-only grant. RBAC, validation, audit and the publish pipeline
   are exactly the editor's. Content crosses as Markdown (marked → HTML → the importer's converter in a new
   plain-HTML mode that skips WordPress shortcodes and `wpautop`; a serializer for the way back) or as the
   editor's JSON.
4. Budget: verifying a token is one indexed D1 read; `last_used_at` is written at most hourly. Tool calls are
   limited to 120 a minute per connection in isolate memory. The MCP code is imported statically like the rest
   of the Worker (module evaluation belongs to startup, not to the 10 ms request budget; see `docs/PERF.md`).
5. Exit tests: `tests/worker/oauth.test.ts` (metadata, registration, CIMD guards, authorize error routing,
   consent, PKCE, code and refresh replay, confidential clients, revocation, audit),
   `tests/worker/mcp.test.ts` (both eras, header validation, version errors, audience, scopes and step-up,
   principal path limits, every tool against real roles, Markdown round trips), query plans for every OAuth
   statement, and the e2e consent flow (`tests/e2e/mcp.ts`).

### Rev 9 notes (passwords, post preview)

1. **Passwords replace passkey-only sign-in** (the owner's decision of 2026-12-13, reversing the rev 3 "passkeys only"
   rule). Passkeys stay as an optional second method and keep working. `migrations/0009_password.sql` adds
   `users.password_hash` and `password_changed_at`. Why PBKDF2 at 20,000 iterations and not OWASP's 600,000:
   Workers cap PBKDF2 at 100,000 and the free plan gives 10 ms of CPU per request (100,000 ≈ 13 ms in
   measurement). The shortfall is covered by a server-side pepper (the hash is PBKDF2 over
   HMAC-SHA256(pepper, password)), a 12-character minimum, a per-account lockout (failures only) on top of the per-IP
   throttle, one generic failure message, and iteration counts stored per hash so they can be raised on a paid
   plan. This is weaker than Argon2 against someone who has stolen **both** the database and the secrets;
   it is not weaker against a database leak alone.
2. Invites carry either credential: `POST /auth/invite/password` or the passkey `invite/verify`. Both end in
   one shared `acceptInvite`, so single use, role grants, audit rows and "recovery signs out old sessions when
   a password is set" behave identically. Changing a password (`PUT /auth/password`) needs the current one and
   revokes the other sessions. The last passkey can be removed only when a password exists.
3. **Post preview**: `POST /api/v1/site/posts/:id/preview` renders any non-trashed post or page (draft, pending,
   scheduled, private, published) through the real theme pipeline (`renderPath` with a `preview` option that
   swaps the path lookup for a lookup by id), optionally with the editor's unsaved title, excerpt and content
   (walked in the request with the same sanitiser as a save). It writes nothing and caches nothing. Visibility
   follows the post API (authors see only their own). The admin shows it in a script-less sandboxed frame with
   device widths; a new post is saved as a draft first.

### Rev 10 notes (whole-site editing)

1. **Invites cannot take over an account.** An invite from a site admin to an address that already has an account
   only adds the site role, and only while signed in as that account. Only a superadmin's invite may set new
   sign-in details. The lockout counts failures, not successful sign-ins.
2. **Freshness.** A visitor who asks for a page that a publish made out of date waits for the new render instead of
   getting the old copy (`UPDATED`); the old copy is a fallback for a failed or slow render only. `POST
   /site/cache/clear` bumps the render generation: one D1 write, no mass delete.
3. **Editor.** The Tiptap schema covers every node of the shared walker, and `openable()` repairs documents the
   server accepts but ProseMirror's stricter schema refuses, so no post opens empty. `walkContent({roundTrip})` and
   `htmlToDoc({source: 'html'})` are inverses, which is what the HTML view and MCP rely on. In the canvas, authors'
   classes and ids are kept in `data-` attributes so they cannot restyle the admin. A block that misses something is
   listed in `WalkResult.incomplete`; `savePost` refuses to publish it.
4. **Preview and Appearance run in their own tabs**, outside the admin frame. `?site=` in their address pins the
   site for that tab. The editor and its preview talk over a `BroadcastChannel`.
5. **Comments** are plain form posts to the Worker (same-origin check, honeypot, per-IP limit, link count, duplicates),
   store no email address, and are purged from trash and spam by the nightly cron.
6. **Site code** (analytics, ads, own scripts) relaxes the page's CSP only while it is in use; otherwise pages keep
   the script-free policy.
7. **Domains.** With a token the admin attaches custom domains through the Cloudflare API. Either way a domain is
   marked `active` when a request arrives on it (`markConnected`, one indexed statement per host and isolate).
8. **MCP** has a third scope, `site:manage`, for menus, theme, settings, comments and code.
9. Exit tests: `tests/worker/{accounts,manage}.test.ts`, the round-trip tests in `packages/shared/test/walker.test.ts`
   and `admin/test/editor.test.ts`, and `tests/e2e/manage.ts`.
