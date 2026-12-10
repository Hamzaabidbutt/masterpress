/**
 * Install masterPress's free-plan WAF rules on a zone (idempotent; your own rules are kept).
 *
 *   CF_API_TOKEN=... pnpm waf --zone example.com --admin-host admin.example.com [--hosts a.com,b.com] [--dry-run]
 *
 * Token permission: Zone → WAF → Edit (and Zone → Zone → Read to look up the zone by name).
 * Without a token, run with --print and paste the expressions in the dashboard.
 */

import { isMain, log, parseArgs } from './lib/run';
import {
  customRules,
  FREE_CUSTOM_RULE_LIMIT,
  FREE_RATELIMIT_RULE_LIMIT,
  mergeRules,
  type Rule,
  rateLimitRule,
} from './lib/waf-rules';

const API = 'https://api.cloudflare.com/client/v4';

async function cf<T>(
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; result: T | null; errors: unknown[] }> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as { result?: T; errors?: unknown[] };
  return { status: res.status, result: json.result ?? null, errors: json.errors ?? [] };
}

async function zoneId(token: string, zone: string) {
  if (/^[0-9a-f]{32}$/.test(zone)) return zone;
  const r = await cf<Array<{ id: string }>>(token, 'GET', `/zones?name=${encodeURIComponent(zone)}`);
  const id = r.result?.[0]?.id;
  if (!id)
    throw new Error(`Zone ${zone} not found (does the token have Zone:Read?) ${JSON.stringify(r.errors)}`);
  return id;
}

async function apply(token: string, zone: string, phase: string, ours: Rule[], limit: number, dry: boolean) {
  const path = `/zones/${zone}/rulesets/phases/${phase}/entrypoint`;
  const cur = await cf<{ rules?: Rule[] }>(token, 'GET', path);
  if (cur.status !== 200 && cur.status !== 404)
    throw new Error(`GET ${phase}: ${cur.status} ${JSON.stringify(cur.errors)}`);
  const { rules, kept } = mergeRules(cur.result?.rules ?? [], ours, limit);
  if (dry) {
    log.ok(`${phase}: would keep ${kept} rule(s) of yours and set ${ours.length} masterPress rule(s)`);
    return;
  }
  const put = await cf(token, 'PUT', path, { rules });
  if (put.status !== 200) throw new Error(`PUT ${phase}: ${put.status} ${JSON.stringify(put.errors)}`);
  log.ok(`${phase}: ${ours.length} masterPress rule(s) installed, ${kept} of yours kept`);
}

export async function runWaf(argv: string[]) {
  const { flags } = parseArgs(argv, ['dry-run', 'print', 'help', 'skip-ratelimit']);
  const adminHost = typeof flags['admin-host'] === 'string' ? flags['admin-host'] : '';
  if (flags.help || !adminHost || (!flags.print && typeof flags.zone !== 'string')) {
    console.log(
      'Usage: CF_API_TOKEN=... pnpm waf --zone <name|id> --admin-host <host> [--hosts h1,h2] [--dry-run] [--print] [--skip-ratelimit]',
    );
    process.exit(flags.help ? 0 : 1);
  }
  const hosts =
    typeof flags.hosts === 'string' ? flags.hosts.split(',').map((h) => h.trim().toLowerCase()) : undefined;
  const custom = customRules({ adminHost, hosts });
  const rl = rateLimitRule();

  if (flags.print) {
    for (const r of [...custom, rl]) console.log(`\n# ${r.description}\n${r.expression}`);
    console.log(
      '\n# R1 settings: characteristics IP, 10 requests / 10 seconds, action Block, duration 10 seconds',
    );
    return;
  }
  const token = process.env.CF_API_TOKEN;
  if (!token) throw new Error('Set CF_API_TOKEN (Zone WAF: Edit) or use --print');
  const zone = await zoneId(token, flags.zone as string);
  log.step(`Applying masterPress WAF rules to zone ${flags.zone}`);
  await apply(
    token,
    zone,
    'http_request_firewall_custom',
    custom,
    FREE_CUSTOM_RULE_LIMIT,
    flags['dry-run'] === true,
  );
  if (!flags['skip-ratelimit']) {
    await apply(token, zone, 'http_ratelimit', [rl], FREE_RATELIMIT_RULE_LIMIT, flags['dry-run'] === true);
  }
}

if (isMain(import.meta.url)) {
  runWaf(process.argv.slice(2)).catch((e) => {
    log.fail((e as Error).message);
    process.exit(1);
  });
}
