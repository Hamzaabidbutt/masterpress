/**
 * One-command setup.
 *
 *   pnpm bootstrap --local [--email you@example.com]
 *       Local dev: .dev.vars secret, local D1 migrations, first superadmin invite.
 *
 *   pnpm bootstrap --admin-host admin.example.com --media-host media.example.com --email you@example.com
 *       Cloudflare (free plan): creates D1, KV, R2 buckets and the queue if missing, writes their ids into
 *       worker/wrangler.jsonc, applies migrations, deploys, stores SESSION_SECRET with `wrangler secret`,
 *       and prints a one-time invite link (you choose your password there) for the first superadmin. Safe to re-run.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runInvite } from './invite';
import { EMAIL_RE } from './lib/invite-sql';
import { isMain, log, parseArgs, ROOT, tryWrangler, WORKER, wrangler } from './lib/run';
import {
  d1Bindings,
  d1Entries,
  hasPlaceholders,
  setAdminRoute,
  setD1Id,
  setKvId,
  setVar,
} from './lib/wrangler-config';

const CONFIG = path.join(WORKER, 'wrangler.jsonc');
const HOST_RE =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function json<T>(out: string): T {
  const start = out.search(/[[{]/);
  return JSON.parse(out.slice(start)) as T;
}

function ensure(label: string, args: string[]) {
  const r = tryWrangler(args);
  if (r.ok) log.ok(`${label} created`);
  else if (/already exists|already taken|10004|11009/i.test(r.out)) log.ok(`${label} already exists`);
  else throw new Error(`${label}: ${r.out.trim().split('\n').slice(-3).join(' ')}`);
}

function local(flags: Record<string, string | true>) {
  log.step('Local development setup');
  const devVars = path.join(WORKER, '.dev.vars');
  if (!existsSync(devVars) || !readFileSync(devVars, 'utf8').includes('SESSION_SECRET=')) {
    writeFileSync(devVars, `SESSION_SECRET=${randomBytes(36).toString('base64url')}\n`, { flag: 'a' });
    log.ok('worker/.dev.vars: SESSION_SECRET generated (git-ignored)');
  } else log.ok('worker/.dev.vars already has SESSION_SECRET');

  for (const db of d1Bindings(readFileSync(CONFIG, 'utf8'))) {
    wrangler(['d1', 'migrations', 'apply', db, '--local'], { quiet: true });
    log.ok(`Local D1 migrations applied (${db})`);
  }

  const email = typeof flags.email === 'string' ? flags.email : 'admin@example.com';
  log.step('First superadmin');
  runInvite([email, '--superadmin', '--local']);
  console.log('Next: `pnpm dev`, then open the link above (password sign-in works on http://localhost).');
}

function remote(flags: Record<string, string | true>) {
  const adminHost = String(flags['admin-host'] ?? '').toLowerCase();
  const mediaHost = String(flags['media-host'] ?? '').toLowerCase();
  const email = typeof flags.email === 'string' ? flags.email : '';
  if (!HOST_RE.test(adminHost) || !HOST_RE.test(mediaHost) || !EMAIL_RE.test(email)) {
    console.log(
      'Usage: pnpm bootstrap --admin-host admin.example.com --media-host media.example.com --email you@example.com',
    );
    console.log('       pnpm bootstrap --local [--email you@example.com]');
    process.exit(1);
  }

  log.step('Checking Cloudflare login');
  const who = tryWrangler(['whoami']);
  if (!who.ok || /not authenticated|You are not logged in/i.test(who.out)) {
    throw new Error(
      'Run `pnpm --filter @masterpress/worker exec wrangler login` (or set CLOUDFLARE_API_TOKEN) first.',
    );
  }
  log.ok('Logged in');

  log.step('Resources (free plan)');
  let dbs = json<Array<{ uuid: string; name: string }>>(wrangler(['d1', 'list', '--json'], { quiet: true }));
  if (!dbs.some((d) => d.name === 'masterpress')) {
    ensure('D1 database masterpress', ['d1', 'create', 'masterpress']);
    dbs = json(wrangler(['d1', 'list', '--json'], { quiet: true }));
  } else log.ok('D1 database masterpress already exists');
  const dbId = dbs.find((d) => d.name === 'masterpress')!.uuid;
  // Extra content shards added with `pnpm shard add --local` have no id yet.
  const shardIds = new Map<string, string>();
  for (const e of d1Entries(readFileSync(CONFIG, 'utf8')).slice(1)) {
    if (!dbs.some((d) => d.name === e.name)) {
      ensure(`D1 database ${e.name} (${e.binding})`, ['d1', 'create', e.name]);
      dbs = json(wrangler(['d1', 'list', '--json'], { quiet: true }));
    }
    shardIds.set(e.binding, dbs.find((d) => d.name === e.name)!.uuid);
  }

  const kvTitles = ['masterpress-config', 'masterpress-CONFIG'];
  let kvs = json<Array<{ id: string; title: string }>>(
    wrangler(['kv', 'namespace', 'list'], { quiet: true }),
  );
  if (!kvs.some((k) => kvTitles.includes(k.title))) {
    ensure('KV namespace masterpress-config', ['kv', 'namespace', 'create', 'masterpress-config']);
    kvs = json(wrangler(['kv', 'namespace', 'list'], { quiet: true }));
  } else log.ok('KV namespace already exists');
  const kvId = kvs.find((k) => kvTitles.includes(k.title))!.id;

  ensure('R2 bucket masterpress-store (private)', ['r2', 'bucket', 'create', 'masterpress-store']);
  ensure('R2 bucket masterpress-media (public via custom domain)', [
    'r2',
    'bucket',
    'create',
    'masterpress-media',
  ]);
  ensure('Queue masterpress-fanout', ['queues', 'create', 'masterpress-fanout']);

  log.step('Writing worker/wrangler.jsonc');
  let cfg = readFileSync(CONFIG, 'utf8');
  cfg = setD1Id(cfg, dbId);
  for (const [binding, id] of shardIds) cfg = setD1Id(cfg, id, binding);
  cfg = setKvId(cfg, kvId);
  cfg = setVar(cfg, 'ADMIN_HOST', adminHost);
  cfg = setVar(cfg, 'MEDIA_HOST', mediaHost);
  cfg = setVar(cfg, 'ENVIRONMENT', 'production');
  cfg = setAdminRoute(cfg, adminHost);
  if (hasPlaceholders(cfg)) throw new Error('wrangler.jsonc still has placeholder ids');
  writeFileSync(CONFIG, cfg);
  log.ok(`D1 ${dbId}, KV ${kvId}, admin host ${adminHost}, media host ${mediaHost}`);

  log.step('Migrations');
  for (const db of d1Bindings(cfg)) wrangler(['d1', 'migrations', 'apply', db, '--remote'], { input: 'y\n' });

  if (!flags['skip-deploy']) {
    log.step('Deploying');
    if (existsSync(path.join(ROOT, 'admin', 'package.json'))) {
      execFileSync('pnpm', ['--filter', '@masterpress/admin', 'build'], { cwd: ROOT, stdio: 'inherit' });
      log.ok('Admin SPA built into worker/dist-assets');
    }
    wrangler(['deploy']);
    const secrets = tryWrangler(['secret', 'list', '--format', 'json']);
    if (!secrets.ok || !secrets.out.includes('"SESSION_SECRET"')) {
      wrangler(['secret', 'put', 'SESSION_SECRET'], {
        input: `${randomBytes(36).toString('base64url')}\n`,
        quiet: true,
      });
      log.ok('SESSION_SECRET stored with `wrangler secret put` (never in code or config)');
    } else log.ok('SESSION_SECRET already set');
  }

  log.step('First superadmin');
  runInvite([email, '--superadmin', '--admin-host', adminHost]);

  log.step('Remaining manual steps (one-time, free)');
  console.log(`  1. R2 → masterpress-media → Settings → Custom Domains → add ${mediaHost}`);
  console.log(
    '     (or: wrangler r2 bucket domain add masterpress-media --domain ' +
      mediaHost +
      ' --zone-id <zone id>)',
  );
  console.log('  2. Optional WAF rules (blocks scanners before they cost a request):');
  console.log(`     CF_API_TOKEN=... pnpm waf --zone <your zone> --admin-host ${adminHost}`);
  console.log('  3. Add sites and their domains in the admin (Network → Sites).');
}

if (isMain(import.meta.url)) {
  const { flags } = parseArgs(process.argv.slice(2), ['local', 'skip-deploy', 'help']);
  try {
    if (flags.local) local(flags);
    else remote(flags);
  } catch (e) {
    log.fail((e as Error).message);
    process.exit(1);
  }
}
