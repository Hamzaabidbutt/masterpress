# Operations

Running masterPress after the first deploy: updates, monitoring, backups, restoring, and lost access.
Setting it up is covered in the [README](../README.md#deploy-to-cloudflare).

Every command below runs from the repository root. Commands that call Cloudflare need you to be logged in
(`pnpm --filter @masterpress/worker exec wrangler login`) or have `CLOUDFLARE_API_TOKEN` set.

## What runs where

| Piece                   | Holds                                                                 | Lost if deleted?                    |
| ----------------------- | --------------------------------------------------------------------- | ----------------------------------- |
| Worker `masterpress`    | the code (public site, admin, API, cron, queue consumer)              | no: redeploy                        |
| D1 `masterpress` (`DB`) | users, sites, domains, audit log; content of the sites stored there   | yes; Time Travel keeps 7 days       |
| D1 `masterpress-2…10`   | content of the sites created there (only if you ran `pnpm shard add`) | yes; Time Travel keeps 7 days       |
| KV `masterpress-config` | which hostname belongs to which site (rebuilt by `pnpm recover`)      | no: `pnpm recover` rewrites it      |
| R2 `masterpress-store`  | rendered pages, sitemaps, feeds (rebuilt on demand) and backups       | pages no; backups yes               |
| R2 `masterpress-media`  | uploaded images                                                       | yes: there is no copy anywhere else |
| Queue                   | render jobs after a publish (the cron picks up anything it misses)    | no                                  |

## Updating

```bash
git pull
```

```bash
pnpm install
```

```bash
pnpm migrate
```

```bash
pnpm deploy
```

`pnpm migrate` applies new migrations to every bound database (`DB` and any `DB_2…`); it skips the ones
already applied, so running it when nothing changed is harmless. Migrations only add tables, columns and
indexes, so the running version keeps working between the two steps.

## Watching it

- **`/admin/usage`** (superadmins): today's use of each free-plan limit, with warnings at 70% and 90%,
  D1 sizes, and each site's share. Account-wide numbers need the optional `CF_API_TOKEN` and
  `CF_ACCOUNT_ID` secrets (README › Tools › Usage).
- **Workers Observability** (dashboard › Workers › masterpress › Observability): logs and CPU time per
  request. Use it to check the CPU budget on real traffic: query `$workers.cpuTimeMs` for
  `POST /api/v1/posts/*` (publishes) and for public `GET`s that missed the cache. [PERF.md](PERF.md) has the
  numbers to compare against.
- **Live logs:** `pnpm --filter @masterpress/worker exec wrangler tail`.

When a daily free-plan limit runs out, Cloudflare refuses the excess until the daily reset at 00:00 UTC.
Pages already in the edge cache keep being served for as long as their cache entries last. The usage page
shows which limit is closest.

## Backups

There are three kinds, for different problems.

1. **D1 Time Travel** (automatic, nothing to set up). Each database can be put back to any minute of the
   last 7 days on the free plan. Use it after a mistake: a bad import, deleted posts, a broken migration.
2. **Site backups** (_Tools › Backups_, started by hand). One NDJSON file per site with its content,
   settings, menus, SEO data and redirects, kept in `masterpress-store` (newest 7 per site). Take one before
   a big change, and download it to keep a copy outside Cloudflare. masterPress cannot import these files yet; they are a readable
   record you can restore from by script if everything else is lost.
3. **A full SQL copy** on your machine:

   ```bash
   pnpm --filter @masterpress/worker exec wrangler d1 export masterpress --remote --compatibility sqlite3_cli_only --output masterpress.sql
   ```

   The databases contain full-text search tables, which the default export refuses. This option includes
   them, but the file can only be loaded into the SQLite command line, not back into D1. Repeat it for
   each `masterpress-N`.

Media files (`masterpress-media`) are not in any of these. To keep a copy, sync the bucket with any
S3-compatible tool using an R2 API token.

## Restoring with Time Travel

Restoring overwrites the database in place. Find the bookmark for the time you want:

```bash
pnpm --filter @masterpress/worker exec wrangler d1 time-travel info masterpress --timestamp=2026-12-12T09:30:00Z
```

Restore it:

```bash
pnpm --filter @masterpress/worker exec wrangler d1 time-travel restore masterpress --timestamp=2026-12-12T09:30:00Z
```

Keep the "previous bookmark" it prints: restoring to it undoes the restore. If the sites you need are in
another database (`pnpm shard list`), restore that one to the same time too.

Then run:

```bash
pnpm recover
```

**Why `pnpm recover` is needed.** A restore puts back the database and its version counters. Copies of pages
in the edge cache and R2 were made after the restore point with higher version numbers, so without this
step they would look up to date and keep showing content the restore removed. `pnpm recover` moves every
site's counters past anything issued before, so each page is rebuilt on its next visit. It also rewrites
the hostname keys in KV from the restored database, because a restore doesn't touch KV. It never deletes
content and can be run again safely. Visitors see the restored site within about 5 minutes.

What a restore cannot undo:

- **Media** is not rolled back. Images uploaded after the restore point stay in the bucket, unused.
  Images deleted after it are gone, and pages that show them will have broken images.
- **Passkeys** registered after the restore point no longer exist. Their owners need a new invite (below).
- **IndexNow** pings already sent stay sent. Search engines recrawl and pick up the restored pages.

## Lost access

Passkeys are the only way to sign in. Someone who loses theirs gets a new invite from the command line:

```bash
pnpm invite you@example.com --superadmin
```

Site members get `--site <handle> --role <role>` instead of `--superadmin`. The link works once and expires
after 7 days. Using it adds a passkey to the existing account and re-enables it if it was disabled. A
superadmin invite never removes rights; a site invite sets that site's role to the one in the invite.
Encourage everyone to register a second passkey (on a phone or a security key) from their profile.

## Connected AI apps

AI apps connect over MCP with OAuth tokens (`docs/MCP.md`). Each person sees and disconnects their own apps
under _Your account › Connected AI apps_; approvals and disconnections are in the audit log
(`oauth.authorize`, `oauth.revoke`), and so is every change an app makes, under the person's name.

Disabling a user stops their apps at once (tokens only work for active users). To cut off every app for
everyone, for example after a leaked database export:

```bash
pnpm --filter @masterpress/worker exec wrangler d1 execute DB --remote --command "UPDATE oauth_grants SET revoked_at = unixepoch() WHERE revoked_at IS NULL; DELETE FROM oauth_tokens; DELETE FROM oauth_codes;"
```

People then connect their apps again. The database holds only hashes of tokens, so an export alone cannot be
used to call `/mcp`, but revoking is cheap. Rotating `SESSION_SECRET` does not affect app tokens.

## Secrets

| Secret           | Used for                                                                                    | Set with                            |
| ---------------- | ------------------------------------------------------------------------------------------- | ----------------------------------- |
| `SESSION_SECRET` | signing the short-lived passkey challenge and hashing IPs for rate limits and the audit log | `pnpm bootstrap` (automatic)        |
| `CF_API_TOKEN`   | optional: account-wide numbers on the usage page (Account Analytics: Read)                  | `wrangler secret put CF_API_TOKEN`  |
| `CF_ACCOUNT_ID`  | optional: goes with `CF_API_TOKEN`                                                          | `wrangler secret put CF_ACCOUNT_ID` |

To rotate `SESSION_SECRET`:

```bash
openssl rand -base64 36 | pnpm --filter @masterpress/worker exec wrangler secret put SESSION_SECRET
```

Nobody is signed out. Sign-ins in progress at that moment (5 minutes at most) have to start again, rate-limit
counters start from zero, and audit-log entries from before and after can no longer be matched by IP.
Secrets are never stored in the repository or in `wrangler.jsonc`.
