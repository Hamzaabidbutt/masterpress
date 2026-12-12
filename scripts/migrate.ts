/**
 * Applies D1 migrations to every database bound in worker/wrangler.jsonc (DB, then any DB_2…DB_10).
 *
 *   pnpm migrate [--local]
 *
 * Run it before `pnpm deploy` when an update adds migrations (docs/OPERATIONS.md). Already-applied
 * migrations are skipped, so it is safe to run at any time.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isMain, log, parseArgs, WORKER, wrangler } from './lib/run';
import { d1Bindings } from './lib/wrangler-config';

export function runMigrate(argv: string[]) {
  const { flags } = parseArgs(argv, ['local']);
  const where = flags.local ? '--local' : '--remote';
  const dbs = d1Bindings(readFileSync(path.join(WORKER, 'wrangler.jsonc'), 'utf8'));
  log.step(`Migrations (${flags.local ? 'local' : 'Cloudflare'})`);
  for (const db of dbs) {
    wrangler(['d1', 'migrations', 'apply', db, where], { input: 'y\n', quiet: true });
    log.ok(db);
  }
  return dbs;
}

if (isMain(import.meta.url)) {
  try {
    runMigrate(process.argv.slice(2));
  } catch (e) {
    log.fail((e as Error).message);
    process.exit(1);
  }
}
