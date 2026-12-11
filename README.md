# masterPress

A multi-site, WordPress-style CMS with built-in technical SEO that runs entirely on the
**Cloudflare Workers free plan** (Workers, D1, KV, R2, Queues, static assets).

> Status: **Phase 4 of 6.**
>
> - Done:
>   - foundation (site resolution, versioned caching, tenancy-safe data layer, passkeys, network admin);
>   - content (admin SPA, block editor, media, content types);
>   - public rendering with the Atlas theme: edge cache → R2 → D1, stale-while-revalidate, exact
>     dependency invalidation, header/footer/sidebar/hook builder, customizer, menus, presets;
>   - SEO: meta, JSON-LD, social cards, sitemaps, robots.txt/llms.txt, hreflang, IndexNow, redirects,
>     404 monitor, and an editor panel with search preview and content analysis.
> - Next: importer, feeds, backups, usage dashboard (Phase 5).
>
> Design: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). CPU budget: [`docs/PERF.md`](docs/PERF.md).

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

Open the printed `http://localhost:8787/admin/invite#…` link to register your passkey. Sites are
resolved by hostname; `*.localhost` names (e.g. `demo.localhost:8787`) work without DNS. Give a site
the domain `demo.localhost` under **Sites & invites** and its public pages are served at
`http://demo.localhost:8787/`. Media is served through the Worker in local development.

## Theme and appearance

Public pages use **Atlas**, an original builder theme:

- **Zero JavaScript.** Drop-downs, the mobile drawer and the search box use CSS and the HTML `popover`
  attribute.
- **Fonts and CSS.** System fonts only, plus one small cached stylesheet.

In the admin:

- **Appearance:**
  - customizer: colours, dark mode, typography, layout, per-type post layouts;
  - site identity;
  - header builder: desktop, mobile and drawer rows with five slots each;
  - footer builder: rows of columns;
  - sidebars (widget areas), and hooks (content at fixed points).

  Several headers, footers and sidebars can coexist with display conditions; the most specific match
  wins. Changes show in a live preview, which renders a real page of your site, before you save.
  **Presets** (Blog, Business) apply a complete design in one click.

- **Menus:** nested menus of pages, posts, categories, post-type archives and custom links, assigned
  to theme locations.
- **Reading:** a static front page and a posts page.

After a change, every page is re-rendered lazily: the next visitor gets the previous copy once, and
the new one from then on. There is no mass purge and no waiting.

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

## Deploy to Cloudflare

```bash
pnpm --filter @masterpress/worker exec wrangler login
```

```bash
pnpm bootstrap --admin-host admin.example.com --media-host media.example.com --email you@example.com
```

This creates (or reuses) the D1 database, KV namespace, R2 buckets and queue, writes their ids into
`worker/wrangler.jsonc`, applies migrations, deploys, stores `SESSION_SECRET` with `wrangler secret put`
and prints a one-time passkey invite. Re-running it is safe.

`ADMIN_HOST` is the passkey relying-party ID: choose it once. Changing it later invalidates every passkey.

## Everyday commands

| Command                                                                     | What it does                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm invite you@example.com --superadmin`                                  | One-time passkey invite (account recovery too). `--site <handle> --role editor` for site members, `--local` for dev.                                                                                                                                                                                                                                                                              |
| `CF_API_TOKEN=… pnpm waf --zone example.com --admin-host admin.example.com` | Installs the free-plan WAF rules (3 custom + 1 rate limit). `--print` shows the expressions to paste by hand.                                                                                                                                                                                                                                                                                     |
| `pnpm test`                                                                 | Worker tests (in workerd with D1), shared-package tests, script tests.                                                                                                                                                                                                                                                                                                                            |
| `pnpm e2e`                                                                  | Browser flows against a real `wrangler dev` on a throwaway database (needs Chromium). Admin: invite → passkey → site → post + image → publish. Public site: zero JS, axe a11y, keyboard/no-JS menus, appearance → live, Lighthouse 100 on both presets (`E2E_LIGHTHOUSE=0` skips Lighthouse). SEO: editor panel and analysis, live head and JSON-LD, sitemap XSD validation, redirects, settings. |
| `pnpm bench`                                                                | Publish-path CPU benchmark (gate: p99 ≤ 5 ms at 5,000 words).                                                                                                                                                                                                                                                                                                                                     |
| `pnpm typecheck` / `pnpm lint`                                              | TypeScript and Biome.                                                                                                                                                                                                                                                                                                                                                                             |

## Security notes

- Passkeys only; no passwords. Sessions are server-side; the database stores only a hash of the token.
- Secrets live in `wrangler secret` (production) and the git-ignored `worker/.dev.vars` (local), never in code.
- Admin mutations require the admin Origin, an `X-MP-Request` header and same-origin fetch metadata.
- Every admin action is written to the audit log.
