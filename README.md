# masterPress

A multi-site, WordPress-style CMS with built-in technical SEO that runs entirely on the
**Cloudflare Workers free plan** (Workers, D1, KV, R2, Queues, static assets).

> Status: **Phase 3 of 6.**
>
> - Done:
>   - foundation (site resolution, versioned caching, tenancy-safe data layer, passkeys, network admin);
>   - content (admin SPA, block editor, media, content types);
>   - public rendering with the Atlas theme: edge cache → R2 → D1, stale-while-revalidate, exact
>     dependency invalidation, header/footer/sidebar/hook builder, customizer, menus, presets.
> - Next: SEO (Phase 4).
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

| Command                                                                     | What it does                                                                                                                                                                                                                                                                                  |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm invite you@example.com --superadmin`                                  | One-time passkey invite (account recovery too). `--site <handle> --role editor` for site members, `--local` for dev.                                                                                                                                                                          |
| `CF_API_TOKEN=… pnpm waf --zone example.com --admin-host admin.example.com` | Installs the free-plan WAF rules (3 custom + 1 rate limit). `--print` shows the expressions to paste by hand.                                                                                                                                                                                 |
| `pnpm test`                                                                 | Worker tests (in workerd with D1), shared-package tests, script tests.                                                                                                                                                                                                                        |
| `pnpm e2e`                                                                  | Browser flows against a real `wrangler dev` on a throwaway database (needs Chromium). Admin: invite → passkey → site → post + image → publish. Public site: zero JS, axe a11y, keyboard/no-JS menus, appearance → live, Lighthouse 100 on both presets (`E2E_LIGHTHOUSE=0` skips Lighthouse). |
| `pnpm bench`                                                                | Publish-path CPU benchmark (gate: p99 ≤ 5 ms at 5,000 words).                                                                                                                                                                                                                                 |
| `pnpm typecheck` / `pnpm lint`                                              | TypeScript and Biome.                                                                                                                                                                                                                                                                         |

## Security notes

- Passkeys only; no passwords. Sessions are server-side; the database stores only a hash of the token.
- Secrets live in `wrangler secret` (production) and the git-ignored `worker/.dev.vars` (local), never in code.
- Admin mutations require the admin Origin, an `X-MP-Request` header and same-origin fetch metadata.
- Every admin action is written to the audit log.
