/**
 * WAF rules for the Cloudflare FREE plan (ARCHITECTURE §6.13). Pure: builds rule objects and merges
 * them into a zone's existing phase entrypoint without touching rules we don't own.
 *
 * Free-plan facts (developers.cloudflare.com/waf): 5 custom rules, no regex `matches`;
 * 1 rate-limiting rule whose expression may only use the URI path (and verified-bot), counted per
 * IP (+ colo), 10 s period, block for 10 s.
 */
export const REF_PREFIX = 'masterpress_';
export const FREE_CUSTOM_RULE_LIMIT = 5;
export const FREE_RATELIMIT_RULE_LIMIT = 1;

export interface Rule {
  ref?: string;
  description?: string;
  expression: string;
  action: string;
  enabled?: boolean;
  ratelimit?: {
    characteristics: string[];
    period: number;
    requests_per_period: number;
    mitigation_timeout: number;
  };
  [k: string]: unknown;
}

const P = 'http.request.uri.path';
const LP = `lower(${P})`;
const q = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const HOST_RE =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export interface WafOptions {
  /** The admin host (allowed to use PUT/PATCH/DELETE and POST anywhere). */
  adminHost: string;
  /** Limit custom rules to these hosts. Empty = whole zone. */
  hosts?: string[];
}

function hostScope(hosts: string[] | undefined) {
  if (!hosts?.length) return '';
  for (const h of hosts) if (!HOST_RE.test(h)) throw new Error(`Invalid hostname ${h}`);
  return ` and http.host in {${hosts.map(q).join(' ')}}`;
}

/**
 * Segment-exact so real post slugs ("/wp-admin-tips/", "/pma-guide/") are never blocked.
 * Slugs can't start with "." or contain one, so dot paths and file extensions are safe to block;
 * "/.well-known/" is deliberately not listed.
 */
export const SCANNER_PREFIXES = [
  '/wp-admin/',
  '/wp-includes/',
  '/cgi-bin/',
  '/phpmyadmin/',
  '/vendor/phpunit/',
  '/.env',
  '/.git',
  '/.aws',
  '/.ssh',
  '/.ht',
  '/.ds_store',
] as const;
export const SCANNER_EXACT = [
  '/wp-admin',
  '/wp-includes',
  '/cgi-bin',
  '/phpmyadmin',
  '/server-status',
] as const;
export const SCANNER_SUFFIXES = ['.php', '.asp', '.aspx', '.jsp', '.cgi', '.env', '.sql', '.bak'] as const;
export const ATTACK_UAS = [
  'sqlmap',
  'nikto',
  'masscan',
  'zgrab',
  'nuclei',
  'dirbuster',
  'gobuster',
  'wpscan',
] as const;

export function customRules(opts: WafOptions): Rule[] {
  if (!HOST_RE.test(opts.adminHost)) throw new Error(`Invalid admin host ${opts.adminHost}`);
  const scope = hostScope(opts.hosts);
  const scanners = [
    `${LP} in {${SCANNER_EXACT.map(q).join(' ')}}`,
    ...SCANNER_PREFIXES.map((p) => `starts_with(${LP}, ${q(p)})`),
    ...SCANNER_SUFFIXES.map((s) => `ends_with(${LP}, ${q(s)})`),
  ].join(' or ');
  return [
    {
      ref: `${REF_PREFIX}c1_scanners`,
      description:
        'masterPress C1: block vulnerability scanners (no PHP here; /wp-content/uploads stays open for redirects)',
      expression: `(${scanners})${scope}`,
      action: 'block',
      enabled: true,
    },
    {
      ref: `${REF_PREFIX}c2_methods`,
      description: 'masterPress C2: public hosts only accept GET/HEAD/OPTIONS, and POST to /_mp/*',
      expression:
        `(http.host ne ${q(opts.adminHost)} and (not http.request.method in {"GET" "HEAD" "POST" "OPTIONS"} ` +
        `or (http.request.method eq "POST" and not starts_with(${P}, "/_mp/"))))${scope}`,
      action: 'block',
      enabled: true,
    },
    {
      ref: `${REF_PREFIX}c3_agents`,
      description: 'masterPress C3: block empty and known attack-tool user agents',
      expression: `(http.user_agent eq "" or ${ATTACK_UAS.map((u) => `contains(lower(http.user_agent), ${q(u)})`).join(' or ')})${scope}`,
      action: 'block',
      enabled: true,
    },
  ];
}

export function rateLimitRule(): Rule {
  return {
    ref: `${REF_PREFIX}r1_ratelimit`,
    description: 'masterPress R1: >10 req/10 s per IP on search, comments and passkey auth',
    // Free plan: path-only expressions. /xx/search covers localized search pages.
    expression: `(ends_with(${P}, "/search") or starts_with(${P}, "/_mp/comment") or starts_with(${P}, "/api/v1/auth/"))`,
    action: 'block',
    enabled: true,
    ratelimit: {
      characteristics: ['ip.src', 'cf.colo.id'],
      period: 10,
      requests_per_period: 10,
      mitigation_timeout: 10,
    },
  };
}

/** Replace our rules (by ref prefix), keep everyone else's, and enforce the plan's rule budget. */
export function mergeRules(existing: Rule[], ours: Rule[], limit: number): { rules: Rule[]; kept: number } {
  const keep = existing
    .filter((r) => !r.ref?.startsWith(REF_PREFIX))
    .map(({ id: _id, version: _v, last_updated: _l, ...r }) => r as Rule);
  const rules = [...keep, ...ours];
  if (rules.length > limit) {
    throw new Error(
      `This zone would have ${rules.length} rules in this phase but the Free plan allows ${limit}. ` +
        `Remove ${rules.length - limit} of your own rule(s) or use --skip.`,
    );
  }
  return { rules, kept: keep.length };
}
