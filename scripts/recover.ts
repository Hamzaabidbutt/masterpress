/**
 * After a D1 Time Travel restore (docs/OPERATIONS.md):
 *
 *   pnpm recover [--local]
 *
 * Moves every site's version counters past anything issued before the restore, so edge and R2 copies
 * made after the restore point are re-rendered, and rewrites the KV routing keys from the restored
 * database. Safe to run more than once; it never deletes content.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  RECOVER_DOMAINS_SQL,
  RECOVER_SITES_SQL,
  type RecoverSiteRow,
  recoverBumpSql,
  recoverKvPlan,
} from './lib/recover-sql';
import { isMain, log, parseArgs, wrangler } from './lib/run';

function parseJson<T>(out: string): T {
  const start = out.search(/[[{]/);
  if (start < 0) throw new Error(`wrangler returned no JSON: ${out.trim().slice(0, 200)}`);
  return JSON.parse(out.slice(start)) as T;
}

function query<T>(sql: string, where: string): T[] {
  const out = wrangler(['d1', 'execute', 'DB', where, '--json', '--command', sql], { quiet: true });
  return parseJson<Array<{ results: T[] }>>(out)[0]?.results ?? [];
}

export function runRecover(argv: string[], now = Date.now()) {
  const { flags } = parseArgs(argv, ['local', 'help']);
  if (flags.help) {
    console.log('Usage: pnpm recover [--local]   (after `wrangler d1 time-travel restore`)');
    return;
  }
  const where = flags.local ? '--local' : '--remote';

  log.step('Version counters');
  wrangler(['d1', 'execute', 'DB', where, '--command', recoverBumpSql(now)], { quiet: true });
  log.ok('Every site re-renders on its next visit (stored copies are kept until then)');

  log.step('Routing keys in KV');
  const sites = query<RecoverSiteRow>(RECOVER_SITES_SQL, where);
  const domains = query<{ hostname: string; siteId: number }>(RECOVER_DOMAINS_SQL, where);
  const keys: string[] = [];
  for (const prefix of ['host:', 'site:']) {
    const out = wrangler(['kv', 'key', 'list', '--binding', 'CONFIG', where, '--prefix', prefix], {
      quiet: true,
    });
    for (const k of parseJson<Array<{ name: string }>>(out)) keys.push(k.name);
  }
  const plan = recoverKvPlan(sites, domains, keys);

  const dir = mkdtempSync(path.join(tmpdir(), 'mp-recover-'));
  try {
    if (plan.put.length) {
      const file = path.join(dir, 'put.json');
      writeFileSync(file, JSON.stringify(plan.put));
      wrangler(['kv', 'bulk', 'put', file, '--binding', 'CONFIG', where], { quiet: true });
    }
    if (plan.delete.length) {
      const file = path.join(dir, 'delete.json');
      writeFileSync(file, JSON.stringify(plan.delete));
      wrangler(['kv', 'bulk', 'delete', file, '--binding', 'CONFIG', where, '--force'], { quiet: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  log.ok(
    `${sites.length} site(s), ${domains.length} domain(s) written; ${plan.delete.length} stale key(s) removed`,
  );
  console.log('\n  Changes reach every location within about 5 minutes (KV and isolate caches).');
  return plan;
}

if (isMain(import.meta.url)) {
  try {
    runRecover(process.argv.slice(2));
  } catch (e) {
    log.fail((e as Error).message);
    process.exit(1);
  }
}
