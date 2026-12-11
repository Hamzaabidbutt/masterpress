# masterPress

A multi-site, WordPress-style CMS with built-in technical SEO that runs entirely on the
**Cloudflare Workers free plan** (Workers, D1, KV, R2, Queues, static assets).

> Status: **Phase 1 of 6** — foundation. Site resolution, versioned caching core, tenancy-safe data
> layer, passkey auth, network admin API, setup/invite/WAF scripts. Public rendering, the admin SPA
> and the Atlas theme arrive in Phases 2–4. Design: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md),
> CPU budget: [`docs/PERF.md`](docs/PERF.md).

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
resolved by hostname; `*.localhost` names (e.g. `demo.localhost:8787`) work without DNS.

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

| Command                                                                     | What it does                                                                                                          |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `pnpm invite you@example.com --superadmin`                                  | One-time passkey invite (account recovery too). `--site <handle> --role editor` for site members, `--local` for dev.  |
| `CF_API_TOKEN=… pnpm waf --zone example.com --admin-host admin.example.com` | Installs the free-plan WAF rules (3 custom + 1 rate limit). `--print` shows the expressions to paste by hand.         |
| `pnpm test`                                                                 | Worker tests (in workerd with D1), shared-package tests, script tests.                                                |
| `pnpm e2e`                                                                  | Browser flow against a real `wrangler dev` on a throwaway database: invite → passkey → site → post + image → publish. |
| `pnpm bench`                                                                | Publish-path CPU benchmark (gate: p99 ≤ 5 ms at 5,000 words).                                                         |
| `pnpm typecheck` / `pnpm lint`                                              | TypeScript and Biome.                                                                                                 |

## Security notes

- Passkeys only; no passwords. Sessions are server-side; the database stores only a hash of the token.
- Secrets live in `wrangler secret` (production) and the git-ignored `worker/.dev.vars` (local), never in code.
- Admin mutations require the admin Origin, an `X-MP-Request` header and same-origin fetch metadata.
- Every admin action is written to the audit log.
