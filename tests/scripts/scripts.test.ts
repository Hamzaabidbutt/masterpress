import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildInvite, inviteLink } from '../../scripts/lib/invite-sql';
import { parseArgs } from '../../scripts/lib/run';
import {
  customRules,
  FREE_CUSTOM_RULE_LIMIT,
  mergeRules,
  REF_PREFIX,
  rateLimitRule,
} from '../../scripts/lib/waf-rules';
import {
  addD1Binding,
  d1Bindings,
  d1Entries,
  hasPlaceholders,
  nextShard,
  readVar,
  setAdminRoute,
  setD1Id,
  setKvId,
  setVar,
} from '../../scripts/lib/wrangler-config';

const wranglerSrc = readFileSync(path.join(import.meta.dirname, '../../worker/wrangler.jsonc'), 'utf8');

/** Tiny evaluator for the subset of Rules language C1 uses, to check what it would block. */
function c1Blocks(p: string) {
  const expr = customRules({ adminHost: 'admin.example.com' })[0]!.expression;
  const lp = p.toLowerCase();
  const exact = /in \{([^}]*)\}/
    .exec(expr)![1]!
    .match(/"[^"]*"/g)!
    .map((s) => JSON.parse(s) as string);
  const prefixes = [...expr.matchAll(/starts_with\([^,]+, "([^"]*)"\)/g)].map((m) => m[1]!);
  const suffixes = [...expr.matchAll(/ends_with\([^,]+, "([^"]*)"\)/g)].map((m) => m[1]!);
  return exact.includes(lp) || prefixes.some((x) => lp.startsWith(x)) || suffixes.some((x) => lp.endsWith(x));
}

describe('WAF rules', () => {
  it('fit the Free plan: ≤5 custom rules, a path-only rate-limit rule with 10 s period/timeout', () => {
    const custom = customRules({ adminHost: 'admin.example.com' });
    expect(custom.length).toBeLessThanOrEqual(FREE_CUSTOM_RULE_LIMIT);
    for (const r of custom) {
      expect(r.expression).not.toMatch(/\bmatches\b/); // regex is not on Free
      expect(r.expression.length).toBeLessThan(4096);
      expect(r.ref?.startsWith(REF_PREFIX)).toBe(true);
    }
    const rl = rateLimitRule();
    expect(rl.ratelimit).toEqual({
      characteristics: ['ip.src', 'cf.colo.id'],
      period: 10,
      requests_per_period: 10,
      mitigation_timeout: 10,
    });
    const fields = rl.expression.match(/\b(http|cf|ip)\.[a-z_.]+/g)!;
    expect(new Set(fields)).toEqual(new Set(['http.request.uri.path']));
  });

  it.each([
    ['/wp-login.php', true],
    ['/xmlrpc.php', true],
    ['/wp-admin', true],
    ['/WP-Admin/setup.php', true],
    ['/.env', true],
    ['/.git/config', true],
    ['/backup.sql', true],
    ['/phpmyadmin/', true],
    ['/wp-admin-tips/', false],
    ['/pma-guide/', false],
    ['/xmlrpc-explained/', false],
    ['/wp-content/uploads/2020/01/a.jpg', false],
    ['/.well-known/security.txt', false],
    ['/search', false],
    ['/', false],
  ])('C1 %s → blocked=%s', (p, blocked) => expect(c1Blocks(p)).toBe(blocked));

  it('C2 exempts the admin host; scoping and hostnames are validated', () => {
    const [, c2] = customRules({ adminHost: 'admin.example.com', hosts: ['a.example.com'] });
    expect(c2!.expression).toContain('http.host ne "admin.example.com"');
    expect(c2!.expression).toContain('http.host in {"a.example.com"}');
    expect(() => customRules({ adminHost: 'admin.example.com', hosts: ['a.com" or true or "'] })).toThrow();
    expect(() => customRules({ adminHost: 'bad host' })).toThrow();
  });

  it('merge keeps foreign rules, replaces ours, and enforces the budget', () => {
    const theirs = { id: 'x', version: '3', ref: 'mine', expression: 'true', action: 'log' };
    const oldOurs = { ref: `${REF_PREFIX}old`, expression: 'false', action: 'block' };
    const ours = customRules({ adminHost: 'admin.example.com' });
    const { rules, kept } = mergeRules([theirs, oldOurs], ours, 5);
    expect(kept).toBe(1);
    expect(rules[0]).toEqual({ ref: 'mine', expression: 'true', action: 'log' });
    expect(rules).toHaveLength(4);
    expect(() => mergeRules([theirs, { ...theirs, ref: 'a' }, { ...theirs, ref: 'b' }], ours, 5)).toThrow(
      /Free plan allows 5/,
    );
  });
});

describe('wrangler.jsonc patches', () => {
  it('replace ids and vars without touching comments', () => {
    let s = setD1Id(wranglerSrc, '11111111-2222-3333-4444-555555555555');
    s = setKvId(s, 'abcdefabcdefabcdefabcdefabcdef12');
    s = setVar(s, 'ADMIN_HOST', 'admin.example.com');
    expect(hasPlaceholders(s)).toBe(false);
    expect(readVar(s, 'ADMIN_HOST')).toBe('admin.example.com');
    expect(s.split('\n').filter((l) => l.trim().startsWith('//')).length).toBe(
      wranglerSrc.split('\n').filter((l) => l.trim().startsWith('//')).length,
    );
    expect(() => setVar(s, 'ADMIN_HOST', 'x"; evil')).toThrow();
    expect(() => setD1Id(s, 'nope')).toThrow();
  });

  it('adds content shard bindings in order, keeping comments and ids', () => {
    expect(d1Bindings(wranglerSrc)).toEqual(['DB']);
    expect(nextShard(wranglerSrc)).toBe('DB_2');
    const id2 = '22222222-2222-2222-2222-222222222222';
    let s = addD1Binding(wranglerSrc, 'DB_2', 'masterpress-2', id2);
    expect(addD1Binding(s, 'DB_2', 'masterpress-2', id2)).toBe(s);
    s = addD1Binding(s, 'DB_3', 'masterpress-3', '00000000-0000-0000-0000-000000000000');
    expect(d1Entries(s)).toEqual([
      { binding: 'DB', name: 'masterpress', id: '00000000-0000-0000-0000-000000000000' },
      { binding: 'DB_2', name: 'masterpress-2', id: id2 },
      { binding: 'DB_3', name: 'masterpress-3', id: '00000000-0000-0000-0000-000000000000' },
    ]);
    expect(nextShard(s)).toBe('DB_4');
    // Still valid JSON once comments are stripped, with the same migrations for every shard.
    const parsed = JSON.parse(s.replace(/^\s*\/\/.*$/gm, '')) as {
      d1_databases: Array<{ binding: string; migrations_dir: string }>;
    };
    expect(parsed.d1_databases.map((d) => d.migrations_dir)).toEqual(Array(3).fill('../migrations'));
    expect(s.split('\n').filter((l) => l.trim().startsWith('//')).length).toBe(
      wranglerSrc.split('\n').filter((l) => l.trim().startsWith('//')).length,
    );
    // setD1Id targets one binding only; remote setup fills in ids of shards added locally.
    const d3 = '33333333-3333-3333-3333-333333333333';
    const filled = setD1Id(setD1Id(s, '11111111-1111-1111-1111-111111111111'), d3, 'DB_3');
    expect(d1Entries(filled).map((e) => e.id)).toEqual(['11111111-1111-1111-1111-111111111111', id2, d3]);
    expect(hasPlaceholders(setKvId(filled, 'abcdefabcdefabcdefabcdefabcdef12'))).toBe(false);
    expect(() => addD1Binding(s, 'DB_11', 'x', id2)).toThrow();
    expect(() => addD1Binding(s, 'DB_4', 'Bad"name', id2)).toThrow();
    let full = wranglerSrc;
    for (let n = 2; n <= 10; n++) full = addD1Binding(full, `DB_${n}`, `masterpress-${n}`, id2);
    expect(nextShard(full)).toBeNull();
  });

  it('admin custom-domain route is idempotent and skipped for workers.dev', () => {
    const once = setAdminRoute(wranglerSrc, 'admin.example.com');
    expect(setAdminRoute(once, 'admin.example.com')).toBe(once);
    expect(once).toContain('"routes": [{ "pattern": "admin.example.com", "custom_domain": true }]');
    expect(setAdminRoute(once, 'mp.me.workers.dev')).not.toContain('"routes"');
  });
});

describe('invite CLI', () => {
  it('matches the Worker token format and stores only the hash', () => {
    const inv = buildInvite({ email: 'Me@Example.com', superadmin: true, now: 1000 });
    expect(inv.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(inv.hash).toBe(createHash('sha256').update(inv.token).digest('hex'));
    expect(inv.sql).toContain(`'${inv.hash}'`);
    expect(inv.sql).not.toContain(inv.token);
    expect(inv.sql).toContain("'me@example.com'");
    expect(inv.sql).toContain(String(1000 + 7 * 86400));
  });

  it('validates input that ends up in SQL', () => {
    expect(() => buildInvite({ email: "x'@a.com", superadmin: true })).toThrow();
    expect(() => buildInvite({ email: 'a@b.com', superadmin: false })).toThrow(/--site/);
    expect(() =>
      buildInvite({ email: 'a@b.com', superadmin: false, siteHandle: "x'; DROP", role: 'admin' }),
    ).toThrow();
    const site = buildInvite({ email: 'a@b.com', superadmin: false, siteHandle: 'demo', role: 'editor' });
    expect(site.sql).toContain("(SELECT id FROM sites WHERE handle = 'demo' AND deleted_at IS NULL)");
  });

  it('links and args', () => {
    expect(inviteLink('admin.example.com', 't', false)).toBe('https://admin.example.com/admin/invite#t');
    expect(inviteLink('localhost', 't', true)).toBe('http://localhost:8787/admin/invite#t');
    expect(parseArgs(['--superadmin', 'a@b.com', '--site', 'demo', '--days=3'], ['superadmin'])).toEqual({
      flags: { superadmin: true, site: 'demo', days: '3' },
      positional: ['a@b.com'],
    });
  });
});

describe('theme stylesheet', () => {
  const root = path.resolve(import.meta.dirname, '../..');
  it('the committed CSS manifest matches the current stylesheet and renderer (run `pnpm build` after edits)', async () => {
    const { cssAsset, manifestSource, renderBuild } = await import('../../scripts/lib/theme-css');
    const source = readFileSync(path.join(root, 'themes/atlas/styles/base.css'), 'utf8');
    const { href, css } = cssAsset(source);
    expect(readFileSync(path.join(root, 'themes/atlas/src/css-manifest.ts'), 'utf8')).toBe(
      manifestSource(href, renderBuild(root, href)),
    );
    // One small render-blocking file, cached forever: keep it well under 20 KB.
    expect(css.length).toBeLessThan(20_000);
  });
  it('minifies comments and whitespace only', async () => {
    const { minifyCss } = await import('../../scripts/lib/theme-css');
    expect(
      minifyCss(
        '/* c */ a > b ,\n c { color: red ; margin: 0 } a :hover{}\n@media (min-width: 600px) { a { x: y; } }',
      ),
    ).toBe('a>b,c{color:red;margin:0}a :hover{}@media (min-width:600px){a{x:y}}');
  });
});
