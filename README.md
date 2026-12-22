# masterPress

A multi-site, WordPress-style CMS with built-in technical SEO that runs entirely on the
**Cloudflare Workers free plan** (Workers, D1, KV, R2, Queues, static assets).

> Status: **all six build phases done.**
>
> - foundation: site resolution, versioned caching, tenancy-safe data layer, password and passkey sign-in, network admin;
> - content: admin SPA, block editor, media, content types;
> - public rendering with the Atlas theme: edge cache → R2 → D1, stale-while-revalidate, exact
>   dependency invalidation, header/footer/sidebar/hook builder, customizer, menus, presets;
> - SEO: meta, JSON-LD, social cards, sitemaps, robots.txt/llms.txt, hreflang, IndexNow, redirects,
>   404 monitor, and an editor panel with search preview and content analysis;
> - tools: WordPress importer, ranked search, RSS/Atom/JSON feeds, backups, broken-link checker,
>   free-plan usage dashboard, budgeted background jobs, optional AI helper;
> - hardening: security review, a headers/CSP test for every kind of response, CPU and bundle budgets,
>   Lighthouse 100 on mobile, demo content, recovery after a database restore;
> - AI apps: an MCP server with OAuth, so Claude, ChatGPT, Cursor and other MCP clients can read and
>   write content as you, with your role on each site.
>
> Docs: [`ARCHITECTURE.md`](docs/ARCHITECTURE.md) (design), [`PERF.md`](docs/PERF.md) (budgets and how to
> measure them), [`OPERATIONS.md`](docs/OPERATIONS.md) (updates, monitoring, backups, restore, lost access),
> [`MCP.md`](docs/MCP.md) (connecting AI apps).

## Requirements

Node ≥ 22.12, pnpm 10, a Cloudflare account (free plan is enough).

## Local development

```bash
pnpm install
```

```bash
pnpm bootstrap --local --email you@example.com
```

```bash
pnpm dev
```

Open the printed `http://localhost:8787/admin/invite#…` link to choose your password. Sites are
resolved by hostname; `*.localhost` names (e.g. `demo.localhost:8787`) work without DNS. Give a site
the domain `demo.localhost` under **Sites & domains** and its public pages are served at
`http://demo.localhost:8787/`. Media is served through the Worker in local development.

### Demo content

`seed/` holds two original demo sites as WordPress export files: a blog (_Balcony Harvest_: 12 posts,
3 pages, categories, tags, a menu) and a small business site (_Alder & Pine Joinery_). To try them:

1. **Sites & domains › Create a site**, with a domain such as `garden.localhost`.
2. **Import**, choose `seed/blog.xml` (or `seed/business.xml`) and run it.
3. **Menus**: assign the imported _Main_ menu to the _Primary_ location.
4. For the business site, **Appearance › Ready-made designs › Business**.

The same files work on a deployed site. They are generated from `seed/content.ts`: edit that, then run
`pnpm seed` (`pnpm test` fails if the XML is out of date).

## Theme and appearance

Public pages use **Atlas**, an original builder theme:

- **Zero JavaScript.** Drop-downs, the mobile drawer and the search box use CSS and the HTML `popover`
  attribute.
- **Fonts and CSS.** System fonts only, plus one small cached stylesheet.

**Appearance** opens in its own tab: settings on the left, your real site on the right, changing as you edit.
Visitors see nothing until you save.

- **Look:** logo and identity, colours with dark mode, fonts, widths, ready-made designs (Blog, Business).
- **Parts:** header (desktop, mobile and drawer rows with five slots each), footer (rows of columns), sidebars
  with widgets, and content inserted at fixed places. Several can coexist with display conditions; the most
  specific match wins.
- **Pages:** the layout of posts, pages, lists and search results.
- **Your own CSS**, printed after the theme's.

**Menus** holds nested menus of pages, posts, categories, archives and custom links. **Settings › Home page**
picks a static front page and a posts page.

After a change the next visitor gets the new page: every stored copy knows which version it was made from.
**Clear cache** in the menu makes every page of a site rebuild on its next visit.

## Editor

A block editor that fills the screen:

- **Add blocks** with `/`, from the **+** panel, or as whole patterns (hero, features, pros and cons, FAQ …).
  Blocks: headings, lists, quote, code, image, gallery, video, section, columns, button, divider, space, FAQ,
  fold-out, callout, table, table of contents, custom HTML.
- **Arrange them** with the handle beside each block (drag, duplicate, move, delete), or the keyboard.
- **Block settings** on the right: style, alignment, link options, CSS class and anchor.
- **Find and replace**, an outline, **Edit as HTML** without losing blocks, revisions, local and server autosave.
- **Preview** opens in its own tab and follows what you type, at desktop, tablet or phone width.
- A button without a link or an FAQ without a question can be saved as a draft; publishing names what is missing.

The posts list publishes, unpublishes, trashes, re-files or opens and closes comments on many posts at once, and
duplicates a post. **Translations** in the editor link the versions of a page in other languages.

## Comments, analytics and ads

- **Comments** (off by default, _Settings › Comments_): a form that works without JavaScript, moderation, replies,
  and spam checks without outside services. Email addresses are not stored.
- **Settings › Code & ads:** Google Analytics, Tag Manager, AdSense, your own code for the head and the end of the
  page, `ads.txt`, and a switch that lets scripts inside Custom HTML blocks run. Pages stay free of JavaScript
  until one of these is used.

## SEO

Built in, with no plugin and no extra requests per page view:

- **Every page** gets a templated title, meta description, robots directives, a canonical URL, hreflang
  links between translations, Open Graph and X cards, and one JSON-LD graph:
  - WebSite with search;
  - the publisher (organization or person);
  - the page, with breadcrumbs and its primary image;
  - an article with its author;
  - FAQ and video entries taken from the content.
- **Crawler files:** `/sitemap.xml` (split by type and taxonomy, with images), `/robots.txt` (with your own
  rules) and `/llms.txt`. They are cached like pages and refresh when content changes.
- **IndexNow** (opt-in) sends new and changed URLs every 5 minutes.
- **Editor panel:**
  - a search-result preview, truncated by pixel width as Google does;
  - focus keyphrase, SEO title and description;
  - a live content analysis (SEO and readability) that runs in a background worker in your browser;
  - social overrides, canonical, noindex/nofollow, schema type, primary category, breadcrumb title;
  - internal-link suggestions.
- **SEO settings** (Editors and up): title templates and separator, which content types and archives
  are indexed, publisher, default share image, verification codes, sitemap/robots/llms options.
  Categories and tags have their own SEO title, description and noindex.
- **Redirects:**
  - exact, prefix and regex rules (301/302/307/308, 410 Gone);
  - automatic redirects when a slug changes;
  - a 404 monitor that turns a missed URL into a redirect in one click.

  Hits and 404s are counted in memory and written about once a minute, so page views never write to
  the database.

## Tools

- **Import from WordPress** (Admins, _Import_): export _All content_ from WordPress
  (_Tools › Export_) and choose the file. It is read and converted in your browser, then sent in small
  requests, so a large blog never strains the Worker.
  - Imported: posts, pages, custom post types that exist on the site, categories and tags (with their
    hierarchy), menus, featured images, and SEO titles and descriptions from Yoast, Rank Math or
    All in One SEO.
  - Content becomes editor blocks: paragraphs (WordPress `wpautop` rules), headings, lists, quotes, code,
    tables, images with captions, galleries, YouTube/Vimeo embeds. Shortcodes and blocks that only a
    WordPress plugin can render are reported, not silently dropped.
  - Media (optional) is downloaded from the old site through a guarded proxy, optimized in your browser
    and uploaded like any other image. The old site must still be online.
  - Old permalinks and old `/wp-content/uploads/…` image URLs 301 to the new addresses.
  - Running the same file again resumes: nothing is imported twice. Stop works at any time.
  - Not imported: comments, password-protected items, the trash.
- **Search:** `/search?q=…` ranks title matches above body matches, filters by content type
  (`&type=page`) and pages through results (`&page=2`). Search pages are `noindex` and cached at the edge.
- **Feeds:** RSS 2.0, Atom and JSON Feed for the site (`/feed`, `/feed/atom`, `/feed/json`), every
  category and tag (`/category/news/feed`), every author and every post-type archive. Pages link them for
  discovery. Full text or summaries, item count, or off, in _SEO_ settings.
- **Backups** (Admins, _Backups_): a full export of the site's content, settings, menus, SEO data
  and redirects as one NDJSON file in your private R2 bucket. It runs in small steps (while the page is
  open, or on the 5-minute cron) and keeps the newest 7. Media files stay in the media bucket. For
  database-level restore points, D1 Time Travel keeps 7 days on the free plan.
- **Broken links** (Editors and up): links in published content are checked in the background. Internal
  links are resolved against the database with no HTTP request; external links get one `HEAD` each,
  weekly when healthy and daily when failing.
- **Usage** (`/admin/usage`): today's use of the free plan (requests, CPU, D1, KV, R2) with meters at
  70% and 90%, D1 sizes, background work per day and each site's footprint. Account-wide figures need an
  optional token: `wrangler secret put CF_API_TOKEN` (_Account Analytics: Read_) and
  `wrangler secret put CF_ACCOUNT_ID`.
- **Background jobs:** the 5-minute cron publishes scheduled posts, renders, sends IndexNow, checks links
  and continues backups. Every tick is metered and stays under the free plan's per-invocation limits
  (50 D1 queries, 50 fetches); what does not fit waits for the next tick.
- **AI helper** (off by default): suggests an SEO title and description, or an excerpt, in the editor.
  Enable it by uncommenting `"ai": { "binding": "AI" }` in `worker/wrangler.jsonc`. It uses Workers AI's
  free daily allocation with a daily cap for the whole installation (`AI_DAILY_LIMIT`, default 50).
  Only the post's title and opening text are sent, and nothing is saved until you save the post.

## AI apps (MCP)

masterPress is an MCP server at `https://<admin host>/mcp`. Add that address to an AI app that supports remote
MCP servers (Claude, ChatGPT, Cursor, VS Code, Claude Code…); the app opens a masterPress page where you sign in
with your password (or passkey) and choose read-only or read-and-write access. Apps can list and read posts, write and update
them in Markdown, manage terms and redirects, read the 404 log and run the SEO analysis. They act as you, with
your role on each site, and every change is in the audit log. _Your account › Connected AI apps_ shows the
address and lists connected apps, each with a Disconnect button. Details: [`docs/MCP.md`](docs/MCP.md).

```bash
claude mcp add --transport http masterpress https://admin.example.com/mcp
```

## Deploy to Cloudflare

```bash
pnpm --filter @masterpress/worker exec wrangler login
```

```bash
pnpm bootstrap --admin-host admin.example.com --media-host media.example.com --email you@example.com
```

This creates (or reuses) the D1 database, KV namespace, R2 buckets and queue, writes their ids into
`worker/wrangler.jsonc`, applies migrations, deploys, stores `SESSION_SECRET` with `wrangler secret put`
and prints a one-time invite link. Re-running it is safe.

`ADMIN_HOST` is also the passkey relying-party ID: choose it once. Changing it later invalidates every passkey (passwords are unaffected).

Then finish the steps it prints:

1. Open the invite link and choose your password.
2. Attach the media host: R2 › `masterpress-media` › Settings › Custom Domains.
3. Optional: install the WAF rules (`pnpm waf`, below).
4. **Sites & domains › Create a site** with its domain, and point that domain's DNS at Cloudflare.

Updates, monitoring, backups and restoring are in [`docs/OPERATIONS.md`](docs/OPERATIONS.md).

### More databases

A free D1 database holds 500 MB (see **D1 storage** on the Usage page). When the first one fills up, add
another:

```bash
pnpm shard add
```

```bash
pnpm deploy
```

`pnpm shard add` creates `masterpress-2` (up to `masterpress-10`), binds it as `DB_2` in
`worker/wrangler.jsonc` and applies the migrations. After the deploy, **Sites & domains › Create a site** offers a
**Database** choice. Existing sites stay where they are: a site's database is chosen when it is created.
`--local` adds one for `pnpm dev`; `pnpm shard list` shows what is bound.

## Everyday commands

| Command                                                                     | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm invite you@example.com --superadmin`                                  | One-time invite link; also how a forgotten password is reset. `--site <handle> --role editor` for site members, `--local` for dev.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `CF_API_TOKEN=… pnpm waf --zone example.com --admin-host admin.example.com` | Installs the free-plan WAF rules (3 custom + 1 rate limit). `--print` shows the expressions to paste by hand.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `pnpm test`                                                                 | Worker tests (in workerd with D1), shared-package tests, script tests.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `pnpm e2e`                                                                  | Browser flows against a real `wrangler dev` on a throwaway database (needs Chromium). Admin: invite → password → site → post + image → preview → publish; wrong then right password; passkey added and used. Public site: zero JS, axe a11y, keyboard/no-JS menus, appearance → live, Lighthouse 100 on both presets (`E2E_LIGHTHOUSE=0` skips Lighthouse). SEO: editor panel and analysis, live head and JSON-LD, sitemap XSD validation, redirects, settings. Tools: WordPress import of the theme unit test export, search, feeds, backups, links, usage. Demo: both `seed/` sites imported through the admin and scored by Lighthouse. MCP: an app connects through the consent page with a password, writes a draft over MCP and is disconnected. |
| `pnpm bench`                                                                | CPU benchmarks: publish (gate: p99 ≤ 5 ms at 5,000 words) and page render (gate: p99 ≤ 5 ms for every page type). See `docs/PERF.md`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `pnpm migrate`                                                              | Applies new migrations to every bound database (`--local` for dev). Run before `pnpm deploy` when updating.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `pnpm recover`                                                              | After a D1 Time Travel restore: rebuilds pages from the restored data and rewrites the hostname keys in KV (`docs/OPERATIONS.md`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `pnpm seed`                                                                 | Regenerates the demo WordPress exports in `seed/` from `seed/content.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `pnpm typecheck` / `pnpm lint`                                              | TypeScript and Biome.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

## Security notes

- Sign-in is email + password (PBKDF2 with a server-side pepper, throttled per IP and per account) or an optional passkey. Sessions are server-side; the database stores only a hash of the token.
- Secrets live in `wrangler secret` (production) and the git-ignored `worker/.dev.vars` (local), never in code.
- Admin mutations require the admin Origin, an `X-MP-Request` header and same-origin fetch metadata.
- Every admin action is written to the audit log.
- AI apps (MCP) get OAuth tokens through a consent page that needs a signed-in user: PKCE only, tokens bound to the
  `/mcp` address, refresh tokens that change on every use (a replayed one ends the connection), hashes only in
  the database. Apps act with the user's role and cannot reach users, sites, settings or other apps.
- Public pages carry a hash-only Content-Security-Policy (no inline script is allowed unless its hash is listed);
  every other response (API, feeds, sitemaps, files) gets `default-src 'none'; sandbox`. `nosniff`, a
  referrer policy and a permissions policy are set on every response, and HSTS in production;
  `tests/worker/headers.test.ts` checks each kind of response.
- Uploads are checked by their content, not their name; SVG is refused. The importer's media proxy refuses
  private, loopback and link-local addresses.
