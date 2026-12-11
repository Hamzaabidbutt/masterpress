/**
 * Backups admin API (cap backups.manage). Starting, downloading and deleting are audited.
 * The admin page calls /step while it is open, so a backup finishes in seconds instead of waiting for
 * the 5-minute cron; each step is bounded (core/backup.ts) and metered like a cron tick.
 */
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import {
  BACKUP_COLS,
  BACKUP_TABLES,
  type BackupRow,
  backupStream,
  deleteBackup,
  parseCursor,
  STEP_COST,
  startBackup,
  stepBackup,
} from '../core/backup';
import { Meter, meterEnv } from '../cron/budget';
import { clock } from '../lib/time';
import { type AppEnv, audit, type Ctx, contentDb, requireCap } from './context';

export const backupRoutes = new Hono<AppEnv>();
backupRoutes.use('/backups', requireCap('backups.manage'));
backupRoutes.use('/backups/*', requireCap('backups.manage'));

const LIST_LIMIT = 20;

function view(b: BackupRow) {
  const cur = parseCursor(b.cursor);
  return {
    id: b.id,
    status: b.status,
    bytes: b.bytes,
    startedAt: b.startedAt,
    finishedAt: b.finishedAt,
    rows: Object.values(cur.rows).reduce((n, v) => n + v, 0),
    /** 0–1, by tables done (the control rows count as the first step). */
    progress: b.status === 'done' ? 1 : Math.max(0, cur.table + 1) / (BACKUP_TABLES.length + 1),
  };
}

async function load(c: Ctx): Promise<BackupRow> {
  const id = Number(c.req.param('id'));
  if (!Number.isSafeInteger(id) || id <= 0) throw new HTTPException(404, { message: 'Not found' });
  const b = await contentDb(c)
    .prepare(`SELECT ${BACKUP_COLS} FROM backups WHERE site_id = ? AND id = ?`)
    .bind(c.get('site').id, id)
    .first<BackupRow>();
  if (!b) throw new HTTPException(404, { message: 'Backup not found' });
  return b;
}

/** A step inside an admin request: the same per-invocation budget, less what the request already used. */
async function step(c: Ctx, b: BackupRow) {
  const meter = new Meter({ d1: 35, fetch: 0, internal: 700 });
  if (!meter.fits(STEP_COST)) return b;
  return (await stepBackup(meterEnv(c.env, meter), c.get('site').shard, b, clock.now(), meter)).backup;
}

backupRoutes.get('/backups', async (c) => {
  const { results } = await contentDb(c)
    .prepare(`SELECT ${BACKUP_COLS} FROM backups WHERE site_id = ? ORDER BY started_at DESC LIMIT ?`)
    .bind(c.get('site').id, LIST_LIMIT)
    .all<BackupRow>();
  return c.json({ backups: results.map(view) });
});

backupRoutes.post('/backups', async (c) => {
  const site = c.get('site');
  const b = await startBackup(c.env, site.shard, site.id, clock.now());
  if (!b) throw new HTTPException(409, { message: 'A backup is already running' });
  await audit(c, { siteId: site.id, action: 'backup.started', entityType: 'backup', entityId: b.id });
  return c.json({ backup: view(await step(c, b)) }, 201);
});

backupRoutes.post('/backups/:id/step', async (c) => {
  return c.json({ backup: view(await step(c, await load(c))) });
});

backupRoutes.get('/backups/:id/download', async (c) => {
  const b = await load(c);
  if (b.status !== 'done') throw new HTTPException(409, { message: 'Backup is not finished' });
  const site = await c.get('cdb').prepare('SELECT handle FROM sites WHERE id = ?').bind(b.siteId).first<{
    handle: string;
  }>();
  const handle = site?.handle ?? `site-${b.siteId}`;
  await audit(c, { siteId: b.siteId, action: 'backup.downloaded', entityType: 'backup', entityId: b.id });
  const date = new Date(b.startedAt * 1000).toISOString().slice(0, 10);
  return new Response(backupStream(c.env, b, { handle }), {
    headers: {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'content-disposition': `attachment; filename="${handle}-${date}-${b.id}.ndjson"`,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    },
  });
});

backupRoutes.delete('/backups/:id', async (c) => {
  const b = await load(c);
  await deleteBackup(c.env, contentDb(c), b);
  await audit(c, { siteId: b.siteId, action: 'backup.deleted', entityType: 'backup', entityId: b.id });
  return c.body(null, 204);
});
