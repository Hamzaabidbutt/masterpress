/**
 * The README's deploy walkthrough (`pnpm bootstrap --admin-host … --media-host … --email …`), run
 * against a fake `wrangler` that behaves like a Cloudflare account: empty on the first run, holding
 * what the first run created on the second. It checks what the script asks Cloudflare to do, in
 * what order, what it writes into wrangler.jsonc, and that the session secret never appears in a
 * command line or a file. A real account run is still the final check (docs/OPERATIONS.md).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addD1Binding } from '../../scripts/lib/wrangler-config';

const ROOT = path.resolve(import.meta.dirname, '../..');
const PLACEHOLDER_D1 = '00000000-0000-0000-0000-000000000000';

interface Call {
  args: string[];
  stdin?: string;
  file?: unknown;
}
interface State {
  loggedIn: boolean;
  d1: Array<{ name: string; uuid: string }>;
  kv: Array<{ title: string; id: string }>;
  r2: string[];
  queues: string[];
  secrets: string[];
  calls: Call[];
  sites: Array<Record<string, unknown>>;
  domains: Array<{ hostname: string; siteId: number }>;
  kvData: Record<string, string>;
}

/** Stands in for `pnpm exec wrangler …`; everything else pnpm might be asked to do fails loudly. */
const FAKE_PNPM = `#!/usr/bin/env node
const fs = require('node:fs');
const file = process.env.FAKE_CF_STATE;
const s = JSON.parse(fs.readFileSync(file, 'utf8'));
const argv = process.argv.slice(2);
if (argv[0] !== 'exec' || argv[1] !== 'wrangler') { console.error('unexpected pnpm ' + argv.join(' ')); process.exit(2); }
const a = argv.slice(2);
const wantsStdin = (a[0] === 'secret' && a[1] === 'put') || (a[0] === 'd1' && a[1] === 'migrations');
const call = { args: a };
if (wantsStdin) call.stdin = fs.readFileSync(0, 'utf8');
s.calls.push(call);
const save = () => fs.writeFileSync(file, JSON.stringify(s));
const hex = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');
const uuid = () => [8, 4, 4, 4, 12].map(hex).join('-');
const banner = '\\n \\u26c5\\ufe0f wrangler 4.0.0\\n-------------------\\n';
const out = (t) => { save(); process.stdout.write(t); process.exit(0); };
const fail = (t) => { save(); process.stderr.write(t); process.exit(1); };
const k = a.slice(0, 2).join(' ');
if (a[0] === 'whoami') s.loggedIn ? out('You are logged in with an OAuth Token.') : fail('You are not logged in.');
else if (k === 'd1 list') out(banner + JSON.stringify(s.d1));
else if (k === 'd1 create') {
  if (s.d1.some((d) => d.name === a[2])) fail('A database with that name already exists [code: 7502]');
  s.d1.push({ name: a[2], uuid: uuid() }); out('Created database ' + a[2]);
} else if (k === 'd1 migrations') out('ok');
else if (k === 'd1 execute') {
  const sql = a[a.indexOf('--command') + 1] || '';
  if (!a.includes('--json')) out('ok');
  const rows = /FROM domains d/.test(sql) ? s.domains : /FROM sites s/.test(sql) ? s.sites : [];
  out(banner + JSON.stringify([{ results: rows, success: true }]));
}
else if (k === 'kv namespace') {
  if (a[2] === 'list') out(JSON.stringify(s.kv));
  if (a[2] === 'create') { s.kv.push({ title: a[3], id: hex(32) }); out('Created ' + a[3]); }
  fail('bad kv');
} else if (k === 'kv key' && a[2] === 'list') {
  const prefix = a[a.indexOf('--prefix') + 1];
  out(JSON.stringify(Object.keys(s.kvData).filter((n) => n.startsWith(prefix)).map((name) => ({ name }))));
} else if (k === 'kv bulk') {
  const items = JSON.parse(fs.readFileSync(a[3], 'utf8'));
  call.file = items;
  if (a[2] === 'put') for (const i of items) s.kvData[i.key] = i.value;
  else if (a[2] === 'delete') { if (!a.includes('--force')) fail('would prompt'); for (const key of items) delete s.kvData[key]; }
  out('Success');
} else if (k === 'r2 bucket') {
  if (s.r2.includes(a[3])) fail('The bucket you tried to create already exists, and you own it. [code: 10004]');
  s.r2.push(a[3]); out('Created bucket ' + a[3]);
} else if (k === 'queues create') {
  if (s.queues.includes(a[2])) fail('Queue name ' + a[2] + ' is already taken [code: 11009]');
  s.queues.push(a[2]); out('Created queue ' + a[2]);
} else if (a[0] === 'deploy') out('Uploaded masterpress');
else if (k === 'secret list') out(JSON.stringify(s.secrets.map((name) => ({ name, type: 'secret_text' }))));
else if (k === 'secret put') { s.secrets.push(a[2]); out('Success! Uploaded secret ' + a[2]); }
else fail('fake wrangler: unhandled ' + a.join(' '));
`;

let dir: string;
let state: string;
let config: string;

function readState(): State {
  return JSON.parse(readFileSync(state, 'utf8')) as State;
}

function bootstrap(args: string[], script = 'setup.ts') {
  const r = spawnSync(process.execPath, ['--import', 'tsx', path.join(dir, 'scripts', script), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, FAKE_CF_STATE: state },
  });
  return { status: r.status, out: r.stdout + r.stderr };
}

const ARGS = [
  '--admin-host',
  'admin.example.com',
  '--media-host',
  'media.example.com',
  '--email',
  'owner@example.com',
];
const verbs = (calls: Call[]) => calls.map((c) => c.args.slice(0, 3).join(' '));

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'mp-deploy-'));
  // A copy of the repo's scripts and Worker config: the run must not touch the real ones.
  mkdirSync(path.join(dir, 'scripts/lib'), { recursive: true });
  for (const f of ['setup.ts', 'invite.ts', 'recover.ts', 'migrate.ts'])
    cpSync(path.join(ROOT, 'scripts', f), path.join(dir, 'scripts', f));
  cpSync(path.join(ROOT, 'scripts/lib'), path.join(dir, 'scripts/lib'), { recursive: true });
  mkdirSync(path.join(dir, 'worker'));
  config = path.join(dir, 'worker/wrangler.jsonc');
  cpSync(path.join(ROOT, 'worker/wrangler.jsonc'), config);
  mkdirSync(path.join(dir, 'bin'));
  writeFileSync(path.join(dir, 'bin/pnpm'), FAKE_PNPM);
  chmodSync(path.join(dir, 'bin/pnpm'), 0o755);
  state = path.join(dir, 'cloudflare.json');
  const empty: State = {
    loggedIn: true,
    d1: [],
    kv: [],
    r2: [],
    queues: [],
    secrets: [],
    calls: [],
    sites: [],
    domains: [],
    kvData: {},
  };
  writeFileSync(state, JSON.stringify(empty));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('deploy walkthrough (pnpm bootstrap, fake Cloudflare account)', () => {
  it('sets up a clean account, in order, and prints a working invite', () => {
    const r = bootstrap(ARGS);
    expect(r.status, r.out).toBe(0);
    const s = readState();

    expect(s.d1.map((d) => d.name)).toEqual(['masterpress']);
    expect(s.kv.map((k) => k.title)).toEqual(['masterpress-config']);
    expect(s.r2).toEqual(['masterpress-store', 'masterpress-media']);
    expect(s.queues).toEqual(['masterpress-fanout']);
    expect(s.secrets).toEqual(['SESSION_SECRET']);

    const v = verbs(s.calls);
    const at = (x: string) => v.indexOf(x);
    expect(at('whoami')).toBe(0);
    expect(at('d1 migrations apply')).toBeGreaterThan(at('queues create masterpress-fanout'));
    expect(at('deploy')).toBeGreaterThan(at('d1 migrations apply'));
    // A secret can only be stored on a Worker that exists.
    expect(at('secret put SESSION_SECRET')).toBeGreaterThan(at('deploy'));
    expect(at('d1 execute DB')).toBeGreaterThan(at('d1 migrations apply'));
    expect(s.calls.find((c) => c.args[1] === 'migrations')!.args).toEqual([
      'd1',
      'migrations',
      'apply',
      'DB',
      '--remote',
    ]);
    expect(s.calls.find((c) => c.args[1] === 'execute')!.args).toContain('--remote');

    // wrangler.jsonc carries the account's real ids and the hosts, and nothing secret.
    const cfg = readFileSync(config, 'utf8');
    expect(cfg).toContain(`"database_id": "${s.d1[0]!.uuid}"`);
    expect(cfg).toContain(`"id": "${s.kv[0]!.id}"`);
    expect(cfg).not.toContain(PLACEHOLDER_D1);
    expect(cfg).toMatch(/"ADMIN_HOST":\s*"admin\.example\.com"/);
    expect(cfg).toMatch(/"MEDIA_HOST":\s*"media\.example\.com"/);
    expect(cfg).toMatch(/"ENVIRONMENT":\s*"production"/);
    expect(cfg).toContain('"pattern": "admin.example.com", "custom_domain": true');

    // The secret travels on stdin only: never in a command line, the config or the output.
    const secret = s.calls.find((c) => c.args[1] === 'put')!.stdin!.trim();
    expect(secret).toMatch(/^[A-Za-z0-9_-]{48}$/);
    for (const c of s.calls) expect(c.args.join(' ')).not.toContain(secret);
    expect(cfg).not.toContain(secret);
    expect(r.out).not.toContain(secret);

    // The printed link holds the token; the database got only its hash.
    const token = r.out.match(/https:\/\/admin\.example\.com\/admin\/invite#([A-Za-z0-9_-]{43})/)?.[1];
    expect(token, r.out).toBeTruthy();
    const sql = s.calls.find((c) => c.args[1] === 'execute')!.args.at(-1)!;
    expect(sql).toContain(createHash('sha256').update(token!).digest('hex'));
    expect(sql).not.toContain(token);
    expect(sql).toContain("'owner@example.com'");

    expect(r.out).toContain('Custom Domains → add media.example.com');
  });

  it('is safe to run again: nothing is created twice and the config does not change', () => {
    expect(bootstrap(ARGS).status).toBe(0);
    const first = readFileSync(config, 'utf8');
    const before = readState();
    const r = bootstrap(ARGS);
    expect(r.status, r.out).toBe(0);
    const s = readState();
    expect(readFileSync(config, 'utf8')).toBe(first);
    expect(s.d1).toEqual(before.d1);
    expect(s.kv).toEqual(before.kv);
    expect(s.secrets).toEqual(['SESSION_SECRET']);
    const again = verbs(s.calls.slice(before.calls.length));
    expect(again).not.toContain('d1 create masterpress');
    expect(again).not.toContain('kv namespace create');
    expect(again).not.toContain('secret put SESSION_SECRET');
    expect(r.out).toContain('already exists');
  });

  it('creates and migrates a database added locally with `pnpm shard add --local`', () => {
    writeFileSync(
      config,
      addD1Binding(readFileSync(config, 'utf8'), 'DB_2', 'masterpress-2', PLACEHOLDER_D1),
    );
    const r = bootstrap(ARGS);
    expect(r.status, r.out).toBe(0);
    const s = readState();
    const shard = s.d1.find((d) => d.name === 'masterpress-2');
    expect(shard).toBeTruthy();
    expect(readFileSync(config, 'utf8')).toContain(`"database_id": "${shard!.uuid}"`);
    const migrated = s.calls.filter((c) => c.args[1] === 'migrations').map((c) => c.args[3]);
    expect(migrated).toEqual(['DB', 'DB_2']);
  });

  it('stops before creating anything when not logged in', () => {
    const s0 = readState();
    writeFileSync(state, JSON.stringify({ ...s0, loggedIn: false }));
    const r = bootstrap(ARGS);
    expect(r.status).toBe(1);
    expect(r.out).toContain('wrangler login');
    expect(verbs(readState().calls)).toEqual(['whoami']);
    expect(readFileSync(config, 'utf8')).toBe(readFileSync(path.join(ROOT, 'worker/wrangler.jsonc'), 'utf8'));
  });

  it('rejects bad hosts and emails before calling Cloudflare', () => {
    for (const bad of [
      ['--admin-host', 'https://admin.example.com', '--media-host', 'media.example.com', '--email', 'a@b.co'],
      ['--admin-host', 'admin.example.com', '--media-host', 'media', '--email', 'a@b.co'],
      ['--admin-host', 'admin.example.com', '--media-host', 'media.example.com', '--email', "x'@b.co"],
    ]) {
      const r = bootstrap(bad);
      expect(r.status).toBe(1);
      expect(r.out).toContain('Usage: pnpm bootstrap');
    }
    expect(readState().calls).toEqual([]);
  });

  it('pnpm recover: bumps the counters, then makes KV match the restored database', () => {
    const site = { id: 1, handle: 'blog', name: 'Blog', status: 'active', primaryHost: 'blog.example.com' };
    const s0 = readState();
    writeFileSync(
      state,
      JSON.stringify({
        ...s0,
        sites: [site],
        domains: [{ hostname: 'Blog.example.com', siteId: 1 }],
        // host:old.example.com and site:2 were added after the restore point.
        kvData: {
          'host:blog.example.com': '{}',
          'host:old.example.com': '{}',
          'site:1': '{}',
          'site:2': '{}',
        },
      }),
    );
    const r = bootstrap(['--local'], 'recover.ts');
    expect(r.status, r.out).toBe(0);
    const s = readState();
    const calls = s.calls.map((c) => c.args);
    expect(calls[0]!.slice(0, 4)).toEqual(['d1', 'execute', 'DB', '--local']);
    expect(calls[0]!.at(-1)).toMatch(
      /^UPDATE sites SET content_version = max\(content_version \+ 1, \d{13}\)/,
    );
    for (const c of calls) expect(c).toContain('--local');
    expect(s.kvData).toEqual({
      'host:blog.example.com': JSON.stringify(site),
      'site:1': JSON.stringify(site),
    });
    expect(s.calls.find((c) => c.args[2] === 'delete')!.file).toEqual(['host:old.example.com', 'site:2']);
    expect(r.out).toContain('1 site(s), 1 domain(s) written; 2 stale key(s) removed');
  });

  it('pnpm migrate: every bound database, remote by default', () => {
    writeFileSync(
      config,
      addD1Binding(readFileSync(config, 'utf8'), 'DB_2', 'masterpress-2', PLACEHOLDER_D1),
    );
    const r = bootstrap([], 'migrate.ts');
    expect(r.status, r.out).toBe(0);
    const calls = readState().calls;
    expect(calls.map((c) => c.args)).toEqual([
      ['d1', 'migrations', 'apply', 'DB', '--remote'],
      ['d1', 'migrations', 'apply', 'DB_2', '--remote'],
    ]);
    expect(calls.every((c) => c.stdin === 'y\n')).toBe(true);
  });
});
