/**
 * Schema rules (ARCHITECTURE §3):
 *  1. Every content table has site_id, and every index / WITHOUT ROWID primary key starts with it,
 *     except the cron-only indexes in CRON_INDEX_ALLOWLIST.
 *  2. The Drizzle mirror matches the SQL migrations.
 *  3. Hot-path queries are index lookups, never table scans.
 */
import { env } from 'cloudflare:workers';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import { IMPORT_CONTROL_SQL, IMPORT_SQL } from '../../worker/src/api/import';
import { LINK_SQL } from '../../worker/src/api/links';
import { SITE_USAGE_SQL } from '../../worker/src/api/usage';
import { BACKUP_TABLES, pageSql } from '../../worker/src/core/backup';
import { SQL_SITE_BY_HOST, SQL_SITE_BY_ID } from '../../worker/src/core/site';
import { SQL_VERSIONS } from '../../worker/src/core/version-store';
import { FEED_SQL } from '../../worker/src/db/dal/feeds';
import { SYSTEM_SQL } from '../../worker/src/db/dal/system';
import { CRON_INDEX_ALLOWLIST } from '../../worker/src/db/rules';
import { schema } from '../../worker/src/db/schema';
import { OAUTH_CLIENT_SQL } from '../../worker/src/oauth/clients';
import { OAUTH_SQL } from '../../worker/src/oauth/tokens';

const J = '["a","b"]';
const importParams: Record<keyof typeof IMPORT_SQL, unknown[]> = {
  get: [1, 1],
  list: [1],
  mappedPosts: [1, J],
  mappedMedia: [1, J],
  mappedMenus: [1, J],
  types: [1],
  taxonomies: [1],
  termsById: [1, '[1,2]'],
  termsBySlug: [1, 'category', J],
  permalinks: [1],
  authors: [1, '[1,2]'],
  slugs: [1, 'post', 0, 'a', 'a-', 'a.'],
  pathsTaken: [1, '["/a","/b"]'],
  mediaById: [1, '[1,2]'],
};

/** Global control-plane tables (not tenant content). */
const CONTROL_TABLES = new Set([
  'sites',
  'domains',
  'users',
  'passkeys',
  'sessions',
  'invites',
  'memberships',
  'auth_throttle',
  'audit_log',
  'usage_daily',
  'jobs',
  'oauth_clients',
  'oauth_grants',
  'oauth_codes',
  'oauth_tokens',
]);

async function tables() {
  const { results } = await env.DB.prepare(
    "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%' AND name NOT LIKE 'posts_fts%'",
  ).all<{ name: string; sql: string }>();
  return results;
}

async function firstIndexColumn(index: string): Promise<string | null> {
  const { results } = await env.DB.prepare(`PRAGMA index_info("${index}")`).all<{
    seqno: number;
    name: string | null;
  }>();
  return results.find((r) => r.seqno === 0)?.name ?? null;
}

describe('site_id-first index rule', () => {
  it('every content table has site_id', async () => {
    const content = (await tables()).filter((t) => !CONTROL_TABLES.has(t.name));
    expect(content.length).toBeGreaterThan(20);
    for (const t of content) {
      const { results } = await env.DB.prepare(`PRAGMA table_info("${t.name}")`).all<{
        name: string;
        notnull: number;
      }>();
      const col = results.find((c) => c.name === 'site_id');
      expect(col, `${t.name}.site_id`).toBeDefined();
      expect(col?.notnull, `${t.name}.site_id NOT NULL`).toBe(1);
    }
  });

  it('every index (incl. WITHOUT ROWID PKs) starts with site_id unless allowlisted', async () => {
    const offenders: string[] = [];
    const allowlistedSeen = new Set<string>();
    for (const t of await tables()) {
      if (CONTROL_TABLES.has(t.name)) continue;
      const { results } = await env.DB.prepare(`PRAGMA index_list("${t.name}")`).all<{
        name: string;
        origin: string;
      }>();
      for (const idx of results) {
        if (CRON_INDEX_ALLOWLIST.has(idx.name)) {
          allowlistedSeen.add(idx.name);
          continue;
        }
        const first = await firstIndexColumn(idx.name);
        if (first !== 'site_id') offenders.push(`${t.name}.${idx.name} (${idx.origin}) starts with ${first}`);
      }
      // WITHOUT ROWID tables: the PK is the table itself; check its declared order.
      if (/WITHOUT\s+ROWID/i.test(t.sql)) {
        const pk = /PRIMARY KEY\s*\(([^)]+)\)/i.exec(t.sql)?.[1]?.split(',')[0]?.trim();
        if (pk !== 'site_id') offenders.push(`${t.name} PRIMARY KEY starts with ${pk}`);
      }
    }
    expect(offenders).toEqual([]);
    expect([...allowlistedSeen].sort()).toEqual([...CRON_INDEX_ALLOWLIST].sort());
  });
});

describe('Drizzle mirror', () => {
  it('every Drizzle column exists in the migrated DB with matching nullability', async () => {
    for (const table of Object.values(schema)) {
      if (!(table instanceof SQLiteTable)) continue;
      const name = getTableName(table);
      const { results } = await env.DB.prepare(`PRAGMA table_info("${name}")`).all<{
        name: string;
        notnull: number;
        pk: number;
      }>();
      const dbCols = new Map(results.map((c) => [c.name, c]));
      expect(results.length, `table ${name} exists`).toBeGreaterThan(0);
      for (const col of Object.values(getTableColumns(table))) {
        const db = dbCols.get(col.name);
        expect(db, `${name}.${col.name}`).toBeDefined();
        if (db && !db.pk) expect(Boolean(db.notnull), `${name}.${col.name} notnull`).toBe(col.notNull);
      }
    }
  });
});

describe('query plans', () => {
  const plans: Array<[string, string, unknown[]]> = [
    ['site by host', SQL_SITE_BY_HOST, ['a.test']],
    ['site by id', SQL_SITE_BY_ID, [1]],
    ['versions', SQL_VERSIONS(3), [1, 2, 3]],
    ['post by path', 'SELECT * FROM posts WHERE site_id = ? AND path = ?', [1, '/x/']],
    [
      'latest posts',
      "SELECT id FROM posts WHERE site_id = ? AND type = 'post' AND status = 'published' ORDER BY published_at DESC LIMIT 10",
      [1],
    ],
    [
      'term archive',
      'SELECT post_id FROM post_terms WHERE site_id = ? AND term_id = ? AND is_public = 1 ORDER BY sort_at DESC LIMIT 10',
      [1, 2],
    ],
    ['post terms', 'SELECT term_id FROM post_terms WHERE site_id = ? AND post_id = ?', [1, 2]],
    ['feed by type', FEED_SQL.byType, [1, 1, 'post', 20]],
    ['feed by term', FEED_SQL.byTerm, [1, 1, 2, 20]],
    ['feed by author', FEED_SQL.byAuthor, [1, 1, 2, 20]],
    ['scheduled (cron)', SYSTEM_SQL.dueScheduled, [1, 10]],
    ['expired trash (cron)', SYSTEM_SQL.expiredTrash, [1, 25]],
    ['render fallback queue (cron)', SYSTEM_SQL.renderQueue, [3]],
    [
      '404 prune for a shard (nightly)',
      'DELETE FROM not_found_log WHERE site_id IN (SELECT value FROM json_each(?)) AND last_seen < ?',
      ['[1,2,3]', 1],
    ],
    ['running backup (cron)', SYSTEM_SQL.runningBackup, []],
    ['due links (cron)', SYSTEM_SQL.linksDue, [1, 40]],
    [
      'usage history',
      'SELECT day, metric, value FROM usage_daily WHERE day >= ? ORDER BY day DESC',
      ['2026-01-01'],
    ],
    ...Object.entries(SITE_USAGE_SQL).map(([k, sql]): [string, string, unknown[]] => [
      `site usage: ${k}`,
      sql,
      [1],
    ]),
    ...Object.entries(IMPORT_SQL).map(([k, sql]): [string, string, unknown[]] => [
      `import: ${k}`,
      sql,
      importParams[k as keyof typeof IMPORT_SQL],
    ]),
    ...Object.entries(IMPORT_CONTROL_SQL).map(([k, sql]): [string, string, unknown[]] => [
      `import (control): ${k}`,
      sql,
      k === 'members' ? [1, '[1,2]', 1] : [1],
    ]),
    // OAuth for AI apps (control DB): every read, burn, touch and prune.
    ['oauth: active grant for app', OAUTH_SQL.activeGrantFor, [1, 'c', 'r']],
    ['oauth: take code', OAUTH_SQL.takeCode, ['h', 1]],
    ['oauth: code state', OAUTH_SQL.codeState, ['h']],
    ['oauth: grant', OAUTH_SQL.grant, [1]],
    ['oauth: take refresh', OAUTH_SQL.takeRefresh, ['h', 1]],
    ['oauth: refresh state', OAUTH_SQL.refreshState, ['h']],
    ['oauth: access token', OAUTH_SQL.access, ['h']],
    ['oauth: touch grant', OAUTH_SQL.touchGrant, [1, 1]],
    ['oauth: token grant', OAUTH_SQL.tokenGrant, ['h']],
    ['oauth: revoke grant', OAUTH_SQL.revokeGrant, [1, 1]],
    ['oauth: delete grant tokens', OAUTH_SQL.deleteGrantTokens, [1]],
    ['oauth: delete grant codes', OAUTH_SQL.deleteGrantCodes, [1]],
    ['oauth: list grants', OAUTH_SQL.listGrants, [1]],
    ['oauth: grant owner', OAUTH_SQL.grantOwner, [1, 1]],
    ['oauth: prune codes (cron)', OAUTH_SQL.pruneCodes, [1]],
    ['oauth: prune tokens (cron)', OAUTH_SQL.pruneTokens, [1]],
    ['oauth: prune revoked (cron)', OAUTH_SQL.pruneRevoked, [1]],
    ['oauth: client', OAUTH_CLIENT_SQL.get, ['c']],
    ['oauth: prune clients (cron)', OAUTH_CLIENT_SQL.pruneUnused, [1, 1]],
    ['broken links report', LINK_SQL.broken, [1, 500]],
    ['unreachable links report', LINK_SQL.unreachable, [1, 500]],
    ['links summary', LINK_SQL.summary, [1]],
    [
      'posts showing a media item',
      "SELECT id, type, path FROM posts WHERE site_id = ? AND featured_media_id = ? AND status = 'published' LIMIT ?",
      [1, 2, 51],
    ],
    [
      'backup retention',
      "SELECT id FROM backups WHERE site_id = ? AND status = 'done' ORDER BY started_at DESC LIMIT -1 OFFSET ?",
      [1, 7],
    ],
    // Every backup export page, first and subsequent (keyset on the table's key after site_id).
    ...BACKUP_TABLES.flatMap(
      (t): Array<[string, string, unknown[]]> => [
        [`backup page ${t.name} (first)`, pageSql(t, true), [1, t.page]],
        [`backup page ${t.name} (next)`, pageSql(t, false), [1, ...t.key.map(() => 1), t.page]],
      ],
    ),
  ];
  async function badPlanSteps(sql: string, params: unknown[]) {
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .bind(...params)
      .all<{ detail: string }>();
    return results
      .map((r) => r.detail)
      .filter(
        // Scanning json_each walks the bound parameter list, not a table.
        (d) =>
          (/^SCAN /.test(d) &&
            !/USING (COVERING )?INDEX/.test(d) &&
            !/^SCAN json_each VIRTUAL TABLE/.test(d)) ||
          /TEMP B-TREE FOR ORDER BY/.test(d),
      );
  }

  it('detector flags an unindexed query (self-check)', async () => {
    expect(await badPlanSteps('SELECT id FROM posts WHERE title = ? ORDER BY word_count', ['x'])).not.toEqual(
      [],
    );
  });

  it('backup pages seek to the key range instead of re-reading the site', async () => {
    for (const t of BACKUP_TABLES) {
      const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${pageSql(t, false)}`)
        .bind(1, ...t.key.map(() => 1), t.page)
        .all<{ detail: string }>();
      expect(results.map((r) => r.detail).join(), t.name).toMatch(/\(site_id=\? AND [^)]*>\?|\)>\(/);
    }
  });

  for (const [label, sql, params] of plans) {
    it(`${label} uses an index`, async () => {
      expect(await badPlanSteps(sql, params)).toEqual([]);
    });
  }
});
