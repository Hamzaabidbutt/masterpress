/**
 * Site backups: a resumable NDJSON export to R2 (STORE, private).
 *
 * A backup is a sequence of steps. Each step reads a few keyset pages (WHERE site_id = ? AND key > ?
 * ORDER BY key, on an index), appends one line per row, and writes the batch as one part object, so a
 * site of any size is exported in bounded work per invocation. The admin page drives steps while it is
 * open; the 5-minute cron tick continues any backup left running. Steps are idempotent: part keys are
 * numbered and the cursor only advances with a compare-and-set, so a step that races another writes the
 * same part and then stops.
 *
 * Line format: {"t":"<table>","r":{…row…}}. The download prepends one header line
 * {"format":"masterpress-backup","version":1,…}. Media files themselves stay in the MEDIA bucket; the
 * export holds their rows (keys, sizes, alt text). Derived data (search index, link checks, queues)
 * is rebuilt rather than exported.
 */

import type { Meter } from '../cron/budget';
import type { Env } from '../env';

export const BACKUP_FORMAT = 'masterpress-backup';
export const BACKUP_VERSION = 1;
export const KEEP_BACKUPS = 7;
/** Per step: at most this many pages and roughly this many bytes (JSON encoding is the CPU cost). */
export const PAGES_PER_STEP = 8;
export const BYTES_PER_STEP = 384 * 1024;

interface TableSpec {
  name: string;
  /** Key columns after site_id, in index order. */
  key: string[];
  /** Rows per page: smaller for tables with large text columns. */
  page: number;
}

/** Export order: definitions first, then content, then things that reference content. */
export const BACKUP_TABLES: readonly TableSpec[] = [
  { name: 'settings', key: ['key'], page: 100 },
  { name: 'post_types', key: ['name'], page: 100 },
  { name: 'taxonomies', key: ['name'], page: 100 },
  { name: 'field_groups', key: ['id'], page: 50 },
  { name: 'authors', key: ['user_id'], page: 100 },
  { name: 'terms', key: ['id'], page: 200 },
  { name: 'media', key: ['id'], page: 200 },
  { name: 'posts', key: ['id'], page: 25 },
  { name: 'post_meta', key: ['post_id', 'meta_key'], page: 200 },
  { name: 'post_terms', key: ['term_id', 'post_id'], page: 500 },
  { name: 'post_revisions', key: ['id'], page: 25 },
  { name: 'menus', key: ['id'], page: 100 },
  { name: 'menu_items', key: ['id'], page: 200 },
  { name: 'theme_parts', key: ['id'], page: 50 },
  { name: 'redirects', key: ['id'], page: 500 },
  { name: 'seo_meta', key: ['object_type', 'object_id'], page: 200 },
  { name: 'schema_blocks', key: ['id'], page: 50 },
  { name: 'comments', key: ['id'], page: 200 },
  { name: 'not_found_log', key: ['path'], page: 500 },
];

export function pageSql(t: TableSpec, first: boolean): string {
  const cols = t.key.join(', ');
  const after = first ? '' : ` AND (${cols}) > (${t.key.map(() => '?').join(', ')})`;
  return `SELECT * FROM ${t.name} WHERE site_id = ?${after} ORDER BY ${cols} LIMIT ?`;
}

export interface Cursor {
  /** Index into BACKUP_TABLES; -1 = the control-DB rows (site, domains, members) not written yet. */
  table: number;
  after: unknown[] | null;
  /** Parts written so far. */
  parts: number;
  rows: Record<string, number>;
}

export interface BackupRow {
  id: number;
  siteId: number;
  prefix: string;
  status: 'running' | 'done' | 'failed';
  cursor: string | null;
  bytes: number;
  startedAt: number;
  finishedAt: number | null;
}

export const BACKUP_COLS =
  'id, site_id AS siteId, r2_prefix AS prefix, status, cursor, bytes, started_at AS startedAt, finished_at AS finishedAt';

export const partKey = (prefix: string, n: number) => `${prefix}part-${String(n).padStart(5, '0')}.ndjson`;
export const manifestKey = (prefix: string) => `${prefix}manifest.json`;
export const parseCursor = (raw: string | null): Cursor =>
  raw ? (JSON.parse(raw) as Cursor) : { table: -1, after: null, parts: 0, rows: {} };

function shardOf(env: Env, shard: string): D1Database {
  if (shard !== 'DB' && !/^DB_\d+$/.test(shard)) throw new Error('bad shard');
  const db = (env as unknown as Record<string, D1Database | undefined>)[shard];
  if (!db) throw new Error(`Shard ${shard} is not bound`);
  return db;
}

const line = (t: string, r: unknown) => `${JSON.stringify({ t, r })}\n`;

/** Starts a backup unless one is already running for the site. Returns the new row, or null. */
export async function startBackup(env: Env, shard: string, siteId: number, now: number) {
  const db = shardOf(env, shard);
  const prefix = `backups/${siteId}/${now}-${crypto.randomUUID().slice(0, 8)}/`;
  return db
    .prepare(
      `INSERT INTO backups (site_id, r2_prefix, status, cursor, bytes, started_at)
       SELECT ?1, ?2, 'running', NULL, 0, ?3
       WHERE NOT EXISTS (SELECT 1 FROM backups WHERE site_id = ?1 AND status = 'running')
       RETURNING ${BACKUP_COLS}`,
    )
    .bind(siteId, prefix, now)
    .first<BackupRow>();
}

export interface StepResult {
  backup: BackupRow;
  /** False when another step advanced the cursor first (this one's part was identical work). */
  advanced: boolean;
}

/** Cost of one step at most: pages + control reads + cursor CAS + manifest/retention. */
export const STEP_COST = { d1: PAGES_PER_STEP + 5, fetch: 0, internal: PAGES_PER_STEP + 10 };

/**
 * One step: up to PAGES_PER_STEP pages / BYTES_PER_STEP into one part, then advance the cursor.
 * The final step writes the manifest, marks the backup done and applies retention.
 */
export async function stepBackup(
  env: Env,
  shard: string,
  b: BackupRow,
  now: number,
  meter?: Meter,
): Promise<StepResult> {
  if (b.status !== 'running') return { backup: b, advanced: false };
  const db = shardOf(env, shard);
  const cur = parseCursor(b.cursor);
  const next: Cursor = { ...cur, rows: { ...cur.rows } };
  let out = '';
  let pages = 0;

  if (next.table === -1) {
    const [site, domains, members] = await env.DB.batch([
      env.DB.prepare(
        'SELECT id, handle, name, status, theme, locale, timezone, created_at, updated_at FROM sites WHERE id = ?',
      ).bind(b.siteId),
      env.DB.prepare(
        'SELECT hostname, is_primary, kind, status, created_at FROM domains WHERE site_id = ? ORDER BY id',
      ).bind(b.siteId),
      env.DB.prepare(
        'SELECT m.user_id, m.role, m.created_at, u.email, u.display_name FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.site_id = ?',
      ).bind(b.siteId),
    ]);
    for (const [t, res] of [
      ['site', site],
      ['domains', domains],
      ['memberships', members],
    ] as const) {
      for (const r of res?.results ?? []) out += line(t, r);
      next.rows[t] = res?.results.length ?? 0;
    }
    next.table = 0;
    pages++;
  }

  while (next.table < BACKUP_TABLES.length && pages < PAGES_PER_STEP && out.length < BYTES_PER_STEP) {
    if (meter && !meter.fits({ d1: 3, internal: 4 })) break; // page + part put + cursor CAS
    const t = BACKUP_TABLES[next.table]!;
    const { results } = await db
      .prepare(pageSql(t, next.after === null))
      .bind(b.siteId, ...(next.after ?? []), t.page)
      .all<Record<string, unknown>>();
    pages++;
    for (const r of results) out += line(t.name, r);
    next.rows[t.name] = (next.rows[t.name] ?? 0) + results.length;
    const last = results.at(-1);
    if (results.length < t.page || !last) {
      next.table++;
      next.after = null;
    } else next.after = t.key.map((k) => last[k]);
  }

  let bytes = b.bytes;
  if (out) {
    const body = new TextEncoder().encode(out);
    await env.STORE.put(partKey(b.prefix, next.parts), body, {
      httpMetadata: { contentType: 'application/x-ndjson' },
    });
    next.parts++;
    bytes += body.byteLength;
  }
  const done = next.table >= BACKUP_TABLES.length;
  if (done) {
    await env.STORE.put(
      manifestKey(b.prefix),
      JSON.stringify({
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        siteId: b.siteId,
        startedAt: b.startedAt,
        finishedAt: now,
        parts: next.parts,
        bytes,
        rows: next.rows,
      }),
      { httpMetadata: { contentType: 'application/json' } },
    );
  }
  const row = await db
    .prepare(
      `UPDATE backups SET cursor = ?1, bytes = ?2, status = ?3, finished_at = ?4
       WHERE site_id = ?5 AND id = ?6 AND status = 'running' AND cursor IS ?7
       RETURNING ${BACKUP_COLS}`,
    )
    .bind(JSON.stringify(next), bytes, done ? 'done' : 'running', done ? now : null, b.siteId, b.id, b.cursor)
    .first<BackupRow>();
  if (!row) {
    const current = await db
      .prepare(`SELECT ${BACKUP_COLS} FROM backups WHERE site_id = ? AND id = ?`)
      .bind(b.siteId, b.id)
      .first<BackupRow>();
    return { backup: current ?? b, advanced: false };
  }
  if (done) await applyRetention(env, db, b.siteId);
  return { backup: row, advanced: true };
}

/** Keys of every object a backup wrote (known from its cursor, so deleting needs no R2 list). */
export function backupKeys(b: BackupRow): string[] {
  const { parts } = parseCursor(b.cursor);
  return [...Array.from({ length: parts }, (_, i) => partKey(b.prefix, i)), manifestKey(b.prefix)];
}

/** Deletes a backup's objects (one R2 call) and its row. */
export async function deleteBackup(env: Env, db: D1Database | D1DatabaseSession, b: BackupRow) {
  await env.STORE.delete(backupKeys(b));
  await db.prepare('DELETE FROM backups WHERE site_id = ? AND id = ?').bind(b.siteId, b.id).run();
}

/** Keeps the newest KEEP_BACKUPS finished backups of a site. */
async function applyRetention(env: Env, db: D1Database, siteId: number) {
  const { results } = await db
    .prepare(
      `SELECT ${BACKUP_COLS} FROM backups WHERE site_id = ? AND status = 'done'
       ORDER BY started_at DESC LIMIT -1 OFFSET ?`,
    )
    .bind(siteId, KEEP_BACKUPS)
    .all<BackupRow>();
  if (!results.length) return;
  await env.STORE.delete(results.flatMap(backupKeys));
  await db
    .prepare('DELETE FROM backups WHERE site_id = ? AND id IN (SELECT value FROM json_each(?))')
    .bind(siteId, JSON.stringify(results.map((r) => r.id)))
    .run();
}

/** The whole backup as one NDJSON stream: a header line, then every part in order. */
export function backupStream(env: Env, b: BackupRow, site: { handle: string }): ReadableStream<Uint8Array> {
  const { parts, rows } = parseCursor(b.cursor);
  let i = -1;
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (i === -1) {
        ctl.enqueue(
          enc.encode(
            line('header', {
              format: BACKUP_FORMAT,
              version: BACKUP_VERSION,
              site: site.handle,
              siteId: b.siteId,
              startedAt: b.startedAt,
              finishedAt: b.finishedAt,
              rows,
            }),
          ),
        );
        i = 0;
        return;
      }
      if (i >= parts) return ctl.close();
      const obj = await env.STORE.get(partKey(b.prefix, i++));
      if (!obj) return ctl.error(new Error(`backup part ${i - 1} is missing`));
      ctl.enqueue(new Uint8Array(await obj.arrayBuffer()));
    },
  });
}
