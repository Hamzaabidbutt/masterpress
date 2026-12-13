/**
 * Create a one-time invite (bootstrap, adding people, or recovery: opening the link for an existing
 * email lets that person choose a new password, which signs out their old sessions).
 *
 *   pnpm invite you@example.com --superadmin            # remote D1
 *   pnpm invite ed@example.com --site demo --role editor
 *   pnpm invite you@example.com --superadmin --local    # wrangler dev database
 *
 * Only the SHA-256 of the token is stored; the link is printed once.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildInvite, inviteLink, type ROLES } from './lib/invite-sql';
import { isMain, log, parseArgs, WORKER, wrangler } from './lib/run';
import { readVar } from './lib/wrangler-config';

export function runInvite(argv: string[]) {
  const { flags, positional } = parseArgs(argv, ['superadmin', 'local', 'help']);
  if (flags.help || !positional[0]) {
    console.log(
      'Usage: pnpm invite <email> (--superadmin | --site <handle> --role <role>) [--local] [--days 7]',
    );
    process.exit(flags.help ? 0 : 1);
  }
  const role = flags.role as (typeof ROLES)[number] | undefined;
  const inv = buildInvite({
    email: positional[0],
    superadmin: flags.superadmin === true,
    siteHandle: typeof flags.site === 'string' ? flags.site : undefined,
    role,
    ttlDays: flags.days ? Number(flags.days) : 7,
  });
  const local = flags.local === true;
  wrangler(['d1', 'execute', 'DB', local ? '--local' : '--remote', '--command', inv.sql], { quiet: true });
  const cfg = readFileSync(path.join(WORKER, 'wrangler.jsonc'), 'utf8');
  const host =
    (typeof flags['admin-host'] === 'string' ? flags['admin-host'] : readVar(cfg, 'ADMIN_HOST')) ??
    'localhost';
  log.ok(`Invite for ${positional[0]} (expires ${new Date(inv.expires * 1000).toISOString()})`);
  console.log(`\n  ${inviteLink(host, inv.token, local)}\n`);
  console.log('  Open it, choose a password. It works once.');
  return inv;
}

if (isMain(import.meta.url)) runInvite(process.argv.slice(2));
