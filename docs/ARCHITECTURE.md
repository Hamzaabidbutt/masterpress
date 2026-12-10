# masterPress — Architecture Proposal (for approval)

Status: **DRAFT, awaiting approval**. No code is written until this is signed off.
Date: 2026-12-10. Target: Cloudflare Workers **Free** plan, Wrangler v4, `compatibility_date` = latest at build time.

---

## 0. Free-plan facts this design is built around (verified against Cloudflare docs, Dec 2026)

| Resource | Free limit | Design consequence |
|---|---|---|
| Worker requests | 100,000 / day (account-wide) | **Every HTML page view costs 1 request.** Static assets are free *only if the Worker is not invoked* → admin SPA, theme CSS, fonts served by Static Assets. Media served from an **R2 custom domain** (not through the Worker). |
| CPU | 10 ms / request **and** 10 ms / cron invocation | No rendering of many pages in one invocation. Fan-out work is split into small units (Queue messages / cron ticks). No PBKDF2 at OWASP iteration counts. |
| Subrequests | 50 external + 1,000 to CF services / invocation | Broken-link checker ≤ 40 URLs per tick. D1 calls are batched. |
| Cron Triggers | **5 per account** | We use 2 (every-minute dispatcher + nightly). |
| D1 | 10 DBs, **500 MB per DB**, 5 GB total, 5M rows read/day, 100k rows written/day; queries **fail** when exceeded (enforced since 2026-09-01) | Indexes on every query path; write-amplification avoided (no per-view writes); data layer supports **sharding sites across multiple D1 DBs** to escape the 500 MB cap. |
| KV | 100k reads/day, **1,000 writes/day**, eventually consistent (~60 s) | KV holds only host→site and site config/version. 1 KV write per publish. A daily KV-write guard falls back to D1-only mode near the cap. |
| R2 | 10 GB, 1M Class A / mo, 10M Class B / mo | Pre-rendered HTML + sitemaps + feeds in a **private** bucket; media in a **public** bucket behind a custom domain. |
| Queues | **Now on Free** (since Feb 2026): 10k ops/day (~3.3k messages) | Used for publish fan-out (sitemaps, feeds, IndexNow). D1-table fallback if the budget is exhausted. |
| Cache API | Works on **custom domains only** (not `*.workers.dev`), per-datacenter, not replicated | Edge HTML cache is only active on custom domains. On workers.dev everything still works, just served from R2. |
| Workers Caching (`cache.enabled`) | Cached hits are **still billed as requests**, and host isn't in the key | **Not used.** We use the Cache API (`caches.default`), whose key includes the host. |
| Durable Objects | Available on Free (SQLite) | Not needed for v1; kept as an option. |
| Workers AI | 10k neurons/day | Optional AI helper, off by default, hard daily cap. |

**Bottom line for capacity:** ~95,000 HTML page views/day across *all* sites (the rest of the 100k is reserved for admin API, cron, search, comments). Images/CSS/fonts don't count. Above that, the upgrade path is Workers Paid ($5/mo) with zero code changes (README will cover it).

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
- **Admin host** (one, e.g. `admin.example.com`, env `ADMIN_HOST`): serves the SPA, `/api/*`, draft previews, passkey login. Reason: passkeys are bound to one RP ID (domain); one admin host means one passkey works for every site. `/admin` on a public site domain → 302 to the admin host.
- **Site hosts** (many): public pages only. `/api/*` is not routed on public hosts except the narrow public endpoints (`/_mp/comment`, `/_mp/search` if JS search enabled).
- **Media host** (one, e.g. `media.example.com`, env `MEDIA_HOST`): R2 public bucket custom domain. Optional per-site media host later (a bucket can have multiple custom domains).

### 1.2 Public request pipeline (GET/HEAD)

```
0. Static asset match? → served free, Worker not invoked.
1. Resolve site by Host
     isolate Map (TTL 30 s) → KV "host:<hostname>" + "site:<id>" → D1 fallback (never writes KV on a page view)
2. Normalize URL: trailing-slash policy (per site, default "always"), lowercase host, strip utm_* / fbclid / gclid
   from the cache key, 301 to primary domain if request came via an alias domain.
3. Redirects: in-isolate compiled map (exact Map + ordered regex list), loaded from R2
   "sites/<id>/redirects.json" when site.config_version changes. Zero D1.
4. Edge cache: caches.default.match(key = normalized URL)
     HIT + header x-mp-cv == site.content_version → serve (304 if If-None-Match matches ETag).   ◄ no D1, no R2
     HIT but stale version → serve stale NOW, ctx.waitUntil(refresh)                              ◄ stale-while-revalidate
5. MISS → R2 STORE "sites/<id>/html/<path>/index.html" (custom metadata: etag, gen, lv)
     fresh → serve + waitUntil(cache.put)
     stale (gen/lv older than site's) → serve stale + waitUntil(re-render → R2 put → cache.put)
6. R2 MISS → render from D1 (Sessions API, "first-unconstrained" → nearest read replica)
     → serve + waitUntil(R2 put + cache.put)
     404 → theme 404 page, cached 60 s, throttled 404 log write (see §6.4)
```

**Deviation from the brief, for your approval:** the brief says cache key = URL + content version. I propose key = URL only, with the version stored in a response header (`x-mp-cv`) and compared on read. Same instant invalidation, but it enables true stale-while-revalidate: after a publish, the first visitor per datacenter gets the previous copy instantly while the new one is fetched in the background, and nobody ever waits on a render except for a never-rendered URL. (With version-in-key, every page in every datacenter becomes a cold miss after each publish.)

### 1.3 Versions / invalidation (3 counters per site)
| Counter | Bumped when | Effect |
|---|---|---|
| `content_version` | any publish/unpublish/update/comment approval/settings change | Edge cache entries become stale (SWR refresh). **1 KV write.** |
| `listing_version` (`lv`) | a change that affects archives/home/feeds | R2 copies of listing pages become stale (re-rendered lazily). Single post pages are overwritten explicitly at publish. |
| `render_generation` (`gen`) | theme switch, theme settings, menus, widgets, site identity | *All* R2 copies stale (lazy re-render on next hit; no mass delete). |

`lv` and `gen` live in the same KV site-config object as `content_version`, so any bump is still one KV write.

**Propagation reality:** KV is eventually consistent (up to ~60 s), plus the 30 s isolate TTL. So "live everywhere" is **≤ ~60–90 s worst case, usually a few seconds** in the datacenter you publish from. The admin host reads the version from D1, so previews and the editor are always current. If you need strict seconds-level global propagation, the alternative costs a D1 read per isolate every few seconds (which breaks "no D1 on cache hit"). I recommend accepting ~60 s.

### 1.4 Publish flow (one admin request, < 10 ms CPU)
1. Zod-validate → one `db.batch([...])`: update post, insert revision, update `post_terms` denormalized sort keys, `seo_meta`, FTS row, extracted links, auto-redirect if slug changed, IndexNow queue row, audit log.
2. Render the post page (hono/jsx → minified HTML, ~1–3 ms CPU) → R2 put with metadata `{etag, gen, lv}`.
3. Bump versions (D1 + 1 KV write; skipped KV if the daily KV-write guard trips — see §6.5).
4. Enqueue a fan-out message: regenerate affected sitemap chunk(s) + sitemap index, RSS/Atom/JSON feeds (site + affected categories), `llms.txt`, IndexNow ping. Each consumer invocation does one small unit of work.
5. Scheduled posts: the every-minute cron picks up `status='scheduled' AND scheduled_for <= now` (partial index), max 10 per tick, and runs the same publisher.

### 1.5 Cron (2 of the 5 allowed triggers)
- `* * * * *` dispatcher (1,440 invocations/day ≈ 1.4% of the request budget, configurable to `*/5`). Each tick runs **one** task by priority: scheduled publish → render_queue fallback drain → IndexNow batch → backup continuation → broken-link batch (≤ 40 URLs) → cleanup. Cursor state lives in `jobs`.
- `17 3 * * *` nightly: start backup job, purge trash > 30 days, expire sessions/invites, prune 404 log, snapshot usage.

---

## 2. Key technical decisions

| Area | Choice | Why |
|---|---|---|
| Router | Hono 4 | Tiny, fast, first-class Workers + JSX. |
| Public templates | `hono/jsx` SSR, rendered at publish time | Zero client JS. |
| ORM | Drizzle (D1 driver) + `drizzle-kit` generating SQL into `/migrations`, applied with `wrangler d1 migrations apply` | FTS5 tables/triggers hand-written in SQL migrations. |
| Read replicas | D1 Sessions API: public = `first-unconstrained`; admin = bookmark cookie (read-your-writes) | |
| Admin SPA | **React 19** + Vite + Tailwind v4 + shadcn/ui + TanStack Router/Query | Served as static assets, so its size never touches the Worker. Preact would fight shadcn/ui for little gain. |
| Editor | **Tiptap 3** (ProseMirror JSON) | Mature block ecosystem; JSON stored, HTML rendered server-side by an allow-list renderer (sanitized by construction). |
| Images | Browser-side: `@jsquash/avif` + `@jsquash/webp` (WASM) in a Web Worker; widths 320/640/960/1280/1920 + LQIP | One multipart upload per image (1 Worker request), Worker streams parts to R2. |
| Auth | **Passkeys only** (`@simplewebauthn/server`), challenge in a signed short-lived cookie (no D1 write), sessions in D1 | PBKDF2 at OWASP's 600k iterations can't fit 10 ms CPU. Bootstrap/recovery via one-time invite links printed by a CLI script. Optional Cloudflare Access JWT check in front of admin. |
| Usage page | Cloudflare **GraphQL Analytics API** (Workers invocations, D1 rows read/written, KV ops, R2 ops), plus internal counters for KV writes / AI / IndexNow | Exact numbers with zero per-view writes. Needs a read-only API token (optional; without it the page shows internal estimates only). |
| Custom domains | Workers Custom Domains API from the superadmin UI if `CF_API_TOKEN` (Workers Routes:Edit + Zone:Read) is set; otherwise step-by-step instructions | |
| Themes | Compiled into the Worker bundle (`/themes/*`), each with a manifest + settings schema (JSON Schema → auto form in admin) | Uploading theme *code* at runtime would need Dynamic Workers (paid). Theme settings/colors/fonts are runtime-editable. |
| Lint/format | Biome | Fast, single tool. |
| Tests | Vitest + `@cloudflare/vitest-pool-workers` (real D1/KV/R2/Queues in Miniflare) for the Worker; Vitest + Testing Library for admin; Playwright + Lighthouse CI for themes | |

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
│  ├─ FREE-TIER.md              # budgets, math, how to upgrade
│  └─ OPERATIONS.md             # backups, D1 Time Travel restore, recovery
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
│  │  ├─ api/                   # /api/v1/* routes: sites, users, posts, terms, media, menus, widgets,
│  │  │                         #   settings, seo, redirects, 404s, comments, import, usage, ai, backups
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
│     ├─ routes/                # dashboard, posts, pages, cpt/:type, media, taxonomies, menus, widgets,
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
├─ themes/
│  ├─ shared/                   # Layout primitives: Head, Picture (srcset/avif/webp), Breadcrumbs, TOC, Pagination
│  ├─ blog/                     # manifest.ts, settings.schema.json, templates/*.tsx, styles.css
│  └─ business/
│
├─ migrations/                  # 0001_control.sql, 0002_content.sql, 0003_fts.sql, …
├─ tests/
│  ├─ worker/                   # tenancy-isolation, pipeline/cache, publish, auth, rbac, redirects,
│  │                            #   sitemaps, feeds, schema/jsonld, cron, queue, limits (subrequest/query counts)
│  ├─ admin/
│  ├─ e2e/                      # Playwright: editor→publish→live, importer, passkey (virtual authenticator)
│  └─ perf/                     # Lighthouse CI budgets, CPU-time microbenchmarks for render paths
├─ seed/                        # 2 demo sites (blog + business) with sample posts, media, menus
└─ scripts/
   ├─ setup.ts                  # one command: create D1/KV/R2/Queue → patch wrangler.jsonc ids → migrate → seed → superadmin invite
   ├─ invite.ts                 # create superadmin/user invite (recovery)
   ├─ add-shard.ts              # create DB_N and move a site to it
   └─ build-assets.ts           # build themes CSS (hashed) + admin → worker/dist-assets
```

---

## 4. Database schema

Conventions: `INTEGER` ids (rowid), timestamps are Unix seconds (`INTEGER`), JSON stored as `TEXT` with `CHECK(json_valid(...))`. Every content table has `site_id` and **every index starts with `site_id`** (except 3 deliberate cross-site system indexes used only by cron, marked ⚙).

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
  listing_version   INTEGER NOT NULL DEFAULT 1,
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
CREATE TABLE site_users (                              -- role + per-site author profile
  site_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','editor','author','contributor')),
  author_slug TEXT NOT NULL, display_name TEXT NOT NULL, bio TEXT,
  avatar_media_id INTEGER, social TEXT,                -- JSON sameAs links for Person schema
  created_at INTEGER NOT NULL,
  PRIMARY KEY (site_id, user_id)
) WITHOUT ROWID;
CREATE UNIQUE INDEX site_users_slug ON site_users(site_id, author_slug);
CREATE INDEX site_users_user ON site_users(user_id);   -- "which sites can I access"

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
CREATE INDEX posts_author  ON posts(site_id, author_id, status, published_at DESC);
CREATE INDEX posts_tree    ON posts(site_id, parent_id, menu_order);
CREATE INDEX posts_i18n    ON posts(site_id, translation_group) WHERE translation_group IS NOT NULL;
CREATE INDEX posts_sched   ON posts(scheduled_for) WHERE status = 'scheduled';   -- ⚙ cron
CREATE INDEX posts_trashed ON posts(trashed_at)    WHERE status = 'trash';       -- ⚙ cron purge

CREATE TABLE post_meta (                               -- custom field values
  site_id INTEGER NOT NULL, post_id INTEGER NOT NULL,
  meta_key TEXT NOT NULL, meta_value TEXT,
  PRIMARY KEY (post_id, meta_key)
) WITHOUT ROWID;
CREATE INDEX post_meta_site ON post_meta(site_id, meta_key);

CREATE TABLE post_revisions (
  id INTEGER PRIMARY KEY, site_id INTEGER NOT NULL, post_id INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'revision' CHECK (kind IN ('revision','autosave')),
  author_id INTEGER NOT NULL,
  title TEXT, excerpt TEXT, content TEXT NOT NULL,
  seo TEXT, meta TEXT,                                 -- snapshots so restore is complete
  created_at INTEGER NOT NULL
);
CREATE INDEX revisions_post ON post_revisions(site_id, post_id, created_at DESC);
CREATE UNIQUE INDEX revisions_autosave ON post_revisions(post_id, author_id) WHERE kind = 'autosave';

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
  PRIMARY KEY (term_id, post_id)
) WITHOUT ROWID;
CREATE INDEX post_terms_archive ON post_terms(site_id, term_id, is_public, sort_at DESC);
CREATE INDEX post_terms_post    ON post_terms(site_id, post_id);

CREATE TABLE media (
  id INTEGER PRIMARY KEY, site_id INTEGER NOT NULL,
  storage_key TEXT NOT NULL,                           -- 's/<site>/2026/12/<id>-<hash>/' in MEDIA bucket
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

CREATE TABLE widgets (
  id INTEGER PRIMARY KEY, site_id INTEGER NOT NULL,
  area TEXT NOT NULL, position INTEGER NOT NULL,
  kind TEXT NOT NULL,                                  -- recent_posts, categories, search, html, block, menu…
  title TEXT, config TEXT NOT NULL DEFAULT '{}', active INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX widgets_area ON widgets(site_id, area, position);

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
CREATE INDEX render_queue_age ON render_queue(enqueued_at);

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
- `site:<id>` → `{ handle, shard, theme, locale, tz, primaryHost, trailingSlash, cv, lv, gen, configVersion, flags }` (1 write per publish/settings change)

### 4.4 R2 layout
- `STORE` (private): `sites/<id>/html/<path>/index.html`, `sites/<id>/sitemaps/*.xml`, `sites/<id>/feeds/*`, `sites/<id>/redirects.json`, `sites/<id>/llms.txt`, `backups/<date>/<site>/<table>-<n>.ndjson`
- `MEDIA` (public via `MEDIA_HOST`): `s/<site>/<yyyy>/<mm>/<id>-<hash>/<w>.avif|.webp`, `original.<ext>` — content-hashed names, `Cache-Control: public, max-age=31536000, immutable`.

---

## 5. Multi-tenancy enforcement (no cross-site leaks)

1. **Only `db/dal/*` can touch D1.** Biome `noRestrictedImports` forbids importing the raw client anywhere else.
2. DAL entry point is `forSite(env, site)` → returns repositories whose every statement binds `site_id` (never `WHERE id = ?` alone — always `WHERE site_id = ? AND id = ?`). Updates/deletes assert `meta.changes` and throw on 0 rows when a row was expected.
3. Request context carries `site` (resolved from Host for public, from the `X-MP-Site` header + `site_users` check for admin). RBAC capability check happens before the DAL is constructed.
4. R2 keys always built by a helper that prefixes `sites/<id>/` / `s/<id>/`; media ids are verified against `site_id` before any R2 op.
5. **Tests** (`tests/worker/tenancy.*.test.ts`): seed sites A and B; for every DAL method and every admin endpoint, prove that A's session/context cannot read, list, update, delete, attach terms/media, restore revisions, or search B's data; FTS queries can't return B's rows; public host A can't render B's paths; cache keys can't collide across hosts. A table-driven test also asserts every content table has `site_id` and every non-⚙ index starts with it (reads `sqlite_schema`).

---

## 6. Feature notes that depend on the limits

6.1 **Roles/capabilities** — WordPress model: Super Admin (all sites, site CRUD, domains, users) › Admin › Editor (all content) › Author (own posts, publish, upload) › Contributor (own drafts, no publish/upload). A capability map is shared between Worker and admin UI.

6.2 **Autosave** — every 5 s to IndexedDB in the browser; to the server only when content changed and at most every 60 s (upsert of a single `autosave` row per post+user).

6.3 **SEO analysis** — runs entirely in the browser (Web Worker) using `packages/shared/seo-analysis`; the score is saved with the post. Internal link suggestions = one FTS5 query (`/api/v1/seo/link-suggestions`) on demand.

6.4 **404 monitor** — no write per 404: an in-isolate counter batches paths and flushes at most once per 60 s per isolate via `waitUntil` (upsert, `hits = hits + n`); known bot/scanner paths (`/wp-login.php`, `.env`, etc.) are dropped; hard daily cap on 404 writes.

6.5 **KV write guard** — counter in `usage_daily`; above 900 writes/day, publishes stop writing KV and public isolates switch to a 5-minute KV TTL + D1 version check on the admin side only. The usage page warns before this happens.

6.6 **Search** — `/search?q=` is server-rendered (no JS), one FTS5 query, cached in the edge cache by query string with the site's `cv`. Noindexed by default.

6.7 **Comments** (off by default) — when enabled on a post, the Turnstile script is loaded **only on that page**; POST `/_mp/comment` verifies Turnstile (1 subrequest), stores as pending; approval re-renders the post.

6.8 **Speculation Rules** — prefetch with `eagerness: "conservative"` by default (each prefetch is a Worker request, so we don't use `moderate`/prerender by default; configurable). View Transitions via CSS `@view-transition { navigation: auto; }`, no JS.

6.9 **Importer** — WXR parsed in the browser (Web Worker, streaming), posted in batches of ~25 items/request. Remote media: the Worker fetches the original from the old site (CORS-free), the browser converts it, and then uploads it the same way as a normal upload. A 1,000-image import costs ~2,000 Worker requests; the UI shows this estimate before starting and can spread imports across days.

6.10 **Backups** — nightly job exports one site/table page at a time over multiple ticks to NDJSON in R2 (stays within 10 ms per tick). Docs cover D1 Time Travel (7 days on Free) and `wrangler d1 export --compatibility sqlite3_cli_only` for FTS-containing DBs.

6.11 **Security headers** — public: strict CSP built at render (hashes for inline critical CSS and speculation rules; `img-src` media host; Turnstile/Web Analytics origins added only when enabled), HSTS, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, `frame-ancestors`. Admin: `__Host-` session cookie (HttpOnly, Secure, SameSite=Strict) + Origin check + required `X-MP-Request` header on mutations (CSRF), `Cache-Control: no-store`.

6.12 **HTML caching headers** — edge entries stored with long `s-maxage` (invalidated by version); browsers get `Cache-Control: public, max-age=60, stale-while-revalidate=600` + `ETag` (configurable). A short browser max-age saves Worker requests on back/forward navigation and repeat views.

---

## 7. Build phases & exit criteria

| Phase | Scope | Exit tests |
|---|---|---|
| 1 | Monorepo, wrangler.jsonc, migrations, site resolution, DAL + tenancy, passkey auth, sessions, RBAC, setup script, superadmin sites/domains/users | tenancy suite, auth/RBAC suite, resolver cache tests, `wrangler deploy --dry-run` |
| 2 | Posts/pages/CPT/fields/taxonomies, revisions/autosave/trash/schedule, media pipeline, admin editor | DAL + API tests, browser image-encode unit tests, Playwright editor flow |
| 3 | Themes (blog, business), render pipeline, edge cache + R2 + SWR, publish flow, menus/widgets | pipeline tests (no D1 on cache hit — asserted via binding spies), CPU microbenchmarks < 5 ms render, Lighthouse CI |
| 4 | SEO: meta/robots/canonical, SERP preview, analyzer, JSON-LD graph, OG/X, sitemaps, robots/llms, hreflang, IndexNow, redirects, 404 monitor | schema validation tests against schema.org shapes, sitemap XSD validation, redirect matrix tests |
| 5 | Importer, FTS search, feeds, backups, cron/queue, usage dashboard, broken links, AI helper (off) | feed validation, cron tick CPU/subrequest budget tests, importer fixtures (real WXR samples) |
| 6 | Perf audit, security review, docs, seed data | Lighthouse 100 mobile, CSP/headers tests, full README walkthrough on a clean account |

---

## 8. Open questions (need your answers before Phase 1)

See the summary in the chat; they are repeated here for the record:
1. Domains: which domain(s) on your Cloudflare account should be the admin host and the media host?
2. Is ≤ ~60 s global propagation after publish (KV consistency) acceptable?
3. Passkeys-only login (no passwords) — OK?
4. Multilingual model: languages inside one site with `/xx/` path prefixes, or one site per language linked by translation groups?
5. OK to use an optional Cloudflare API token (Analytics Read, + Workers Routes Edit for domain automation)?
6. Every-minute cron (1,440 requests/day) or every 5 minutes (288/day, scheduled posts up to 5 min late)?
