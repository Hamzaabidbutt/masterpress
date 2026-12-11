import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  BACKUP_TABLES,
  type BackupRow,
  backupKeys,
  KEEP_BACKUPS,
  startBackup,
  stepBackup,
} from '../../worker/src/core/backup';
import { tick } from '../../worker/src/cron';
import { Meter, TICK_LIMITS } from '../../worker/src/cron/budget';
import { count } from './helpers';
import { signUp } from './users';

type Client = Awaited<ReturnType<typeof signUp>>['client'];
interface View {
  id: number;
  status: string;
  bytes: number;
  rows: number;
  progress: number;
}
let root: Client;
let editor: Client;
let siteId: number;
let otherId: number;
const now = () => Math.floor(Date.now() / 1000);
const doc = (t: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }],
});

async function post(title: string, extra: Record<string, unknown> = {}) {
  const res = await root.json<{ post: { id: number } }>('POST', '/api/v1/site/posts', {
    title,
    status: 'published',
    content: doc(`${title} — body with "quotes", <tags> and ]]> and ünïcode`),
    ...extra,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.post.id;
}

/** Runs a backup to completion through the admin API; returns the final view and the step count. */
async function runBackup(c: Client) {
  const start = await c.json<{ backup: View }>('POST', '/api/v1/site/backups');
  expect(start.status, JSON.stringify(start.body)).toBe(201);
  let b = start.body.backup;
  let steps = 1;
  while (b.status === 'running') {
    const r = await c.json<{ backup: View }>('POST', `/api/v1/site/backups/${b.id}/step`);
    expect(r.status).toBe(200);
    expect(r.body.backup.progress).toBeGreaterThanOrEqual(b.progress);
    b = r.body.backup;
    if (++steps > 100) throw new Error('backup never finished');
  }
  return { b, steps };
}

async function download(c: Client, id: number) {
  const res = await c.req('GET', `/api/v1/site/backups/${id}/download`);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('application/x-ndjson');
  expect(res.headers.get('content-disposition')).toMatch(
    /^attachment; filename="backup-site-\d{4}-\d\d-\d\d-\d+\.ndjson"$/,
  );
  const text = await res.text();
  expect(text.endsWith('\n')).toBe(true);
  return text
    .trimEnd()
    .split('\n')
    .map((l) => JSON.parse(l) as { t: string; r: Record<string, unknown> });
}

beforeAll(async () => {
  root = (await signUp({ email: 'root-backup@example.com', isSuperadmin: true })).client;
  const mk = async (handle: string) =>
    (
      await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
        name: `Backup ${handle}`,
        handle,
      })
    ).body.site.id;
  siteId = await mk('backup-site');
  otherId = await mk('backup-other');
  root.site = otherId;
  await post('Other site secret');
  root.site = siteId;
  editor = (await signUp({ email: 'backup-editor@example.com', siteId, role: 'editor' })).client;
  editor.site = siteId;

  const tag = (
    await root.json<{ term: { id: number } }>('POST', '/api/v1/site/terms', {
      taxonomy: 'post_tag',
      name: 'Saved',
    })
  ).body.term.id;
  // More posts than one page (25), so the posts table spans several keyset pages and steps.
  for (let i = 0; i < 60; i++) await post(`Keep ${i}`, { termIds: i % 2 ? [tag] : [] });
  await root.json('POST', '/api/v1/site/redirects', { source: '/old', target: '/keep-1', status: 301 });
});

describe('backups', () => {
  it('exports every row of the site, and nothing of other sites', async () => {
    const { b, steps } = await runBackup(root);
    expect(b.status).toBe('done');
    expect(steps).toBeGreaterThan(1);
    expect(b.progress).toBe(1);

    const lines = await download(root, b.id);
    const [header, ...rows] = lines;
    expect(header).toMatchObject({ t: 'header', r: { format: 'masterpress-backup', version: 1, siteId } });
    expect(rows.find((l) => l.t === 'site')?.r).toMatchObject({ id: siteId, handle: 'backup-site' });

    for (const t of BACKUP_TABLES) {
      const got = rows.filter((l) => l.t === t.name);
      const n = await count(`SELECT COUNT(*) n FROM ${t.name} WHERE site_id = ?`, siteId);
      expect({ table: t.name, rows: got.length }).toEqual({ table: t.name, rows: n });
      expect((header!.r.rows as Record<string, number>)[t.name]).toBe(n);
      // Keyset paging never repeats a row.
      const keys = new Set(got.map((l) => JSON.stringify(t.key.map((k) => l.r[k]))));
      expect(keys.size).toBe(got.length);
    }
    expect(rows.filter((l) => l.t === 'posts').length).toBeGreaterThanOrEqual(60);
    expect(
      rows.every((l) => ['site', 'domains', 'memberships'].includes(l.t) || l.r.site_id === siteId),
    ).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('Other site secret');
    // Content survives byte-for-byte.
    const keep = rows.find((l) => l.t === 'posts' && l.r.title === 'Keep 3');
    expect(String(keep?.r.content)).toContain('<tags> and ]]> and ünïcode');
    expect(rows.find((l) => l.t === 'memberships' && l.r.email === 'backup-editor@example.com')?.r.role).toBe(
      'editor',
    );
    expect(b.bytes).toBeGreaterThan(0);

    expect(
      await count(
        "SELECT COUNT(*) n FROM audit_log WHERE site_id = ? AND action IN ('backup.started', 'backup.downloaded') AND entity_id = ?",
        siteId,
        String(b.id),
      ),
    ).toBe(2);
  });

  it('allows one running backup per site', async () => {
    const first = await startBackup(env, 'DB', siteId, now());
    expect(first).not.toBeNull();
    const again = await root.json('POST', '/api/v1/site/backups');
    expect(again.status).toBe(409);
    // Finish it so later tests start clean.
    let b = first as BackupRow;
    while (b.status === 'running') b = (await stepBackup(env, 'DB', b, now())).backup;
  });

  it('racing steps write the same part once and only one advances', async () => {
    const b = (await startBackup(env, 'DB', siteId, now())) as BackupRow;
    const [x, y] = await Promise.all([stepBackup(env, 'DB', b, now()), stepBackup(env, 'DB', b, now())]);
    expect([x.advanced, y.advanced].sort()).toEqual([false, true]);
    let cur = (x.advanced ? x : y).backup;
    while (cur.status === 'running') cur = (await stepBackup(env, 'DB', cur, now())).backup;
    const lines = await download(root, cur.id);
    expect(lines.filter((l) => l.t === 'posts').length).toBe(
      await count('SELECT COUNT(*) n FROM posts WHERE site_id = ?', siteId),
    );
  });

  it('the cron tick continues a running backup within its budget', async () => {
    const b = (await startBackup(env, 'DB', siteId, now())) as BackupRow;
    let ticks = 0;
    for (;;) {
      const meter = new Meter();
      const out = await tick(env, now(), { meter });
      expect(out.usage.d1).toBeLessThanOrEqual(TICK_LIMITS.d1);
      expect(out.usage.internal).toBeLessThanOrEqual(TICK_LIMITS.internal);
      expect(out.errors).toEqual([]);
      expect(out.backupSteps).toBe(1);
      ticks++;
      const row = await env.DB.prepare('SELECT status FROM backups WHERE id = ?').bind(b.id).first<{
        status: string;
      }>();
      if (row?.status === 'done') break;
      if (ticks > 50) throw new Error('cron never finished the backup');
    }
    expect(ticks).toBeGreaterThan(1);
  });

  it(`keeps the newest ${KEEP_BACKUPS} finished backups and deletes older objects`, async () => {
    const done = () =>
      env.DB.prepare(
        "SELECT id, site_id AS siteId, r2_prefix AS prefix, status, cursor, bytes, started_at AS startedAt, finished_at AS finishedAt FROM backups WHERE site_id = ? AND status = 'done'",
      )
        .bind(siteId)
        .all<BackupRow>()
        .then((r) => r.results);
    const before = await done();
    expect(before.length).toBeGreaterThan(1);
    for (const k of backupKeys(before[0]!)) expect(await env.STORE.head(k)).not.toBeNull();
    // New backups in later seconds, until retention has had to drop some.
    let n = before.length;
    for (let t = now() + 10; n <= KEEP_BACKUPS + 1; t += 10, n++) {
      let b = (await startBackup(env, 'DB', siteId, t)) as BackupRow;
      while (b.status === 'running') b = (await stepBackup(env, 'DB', b, t)).backup;
    }
    const after = await done();
    expect(after).toHaveLength(KEEP_BACKUPS);
    const kept = new Set(after.map((b) => b.id));
    const dropped = before.filter((b) => !kept.has(b.id));
    expect(dropped.length).toBeGreaterThan(0);
    for (const b of dropped) {
      for (const k of backupKeys(b)) expect(await env.STORE.head(k)).toBeNull();
      expect(b.startedAt).toBeLessThanOrEqual(Math.min(...after.map((a) => a.startedAt)));
    }
  });

  it('delete removes the objects and the row (audited)', async () => {
    const list = await root.json<{ backups: View[] }>('GET', '/api/v1/site/backups');
    const victim = list.body.backups[0]!;
    const row = await env.DB.prepare(
      'SELECT id, site_id AS siteId, r2_prefix AS prefix, status, cursor, bytes, started_at AS startedAt, finished_at AS finishedAt FROM backups WHERE id = ?',
    )
      .bind(victim.id)
      .first<BackupRow>();
    expect((await root.req('DELETE', `/api/v1/site/backups/${victim.id}`)).status).toBe(204);
    for (const k of backupKeys(row!)) expect(await env.STORE.head(k)).toBeNull();
    expect(await count('SELECT COUNT(*) n FROM backups WHERE id = ?', victim.id)).toBe(0);
    expect(
      await count(
        "SELECT COUNT(*) n FROM audit_log WHERE action = 'backup.deleted' AND entity_id = ?",
        String(victim.id),
      ),
    ).toBe(1);
  });

  it('needs backups.manage, and backups of other sites are not found', async () => {
    expect((await editor.json('GET', '/api/v1/site/backups')).status).toBe(403);
    expect((await editor.json('POST', '/api/v1/site/backups')).status).toBe(403);
    const list = await root.json<{ backups: View[] }>('GET', '/api/v1/site/backups');
    const id = list.body.backups[0]!.id;
    root.site = otherId;
    expect((await root.req('GET', `/api/v1/site/backups/${id}/download`)).status).toBe(404);
    expect((await root.req('DELETE', `/api/v1/site/backups/${id}`)).status).toBe(404);
    root.site = siteId;
  });
});
