/**
 * Superadmin ("network") API: sites, domains, users, invites. Every mutation is audited and, where it
 * changes host routing or site identity, republishes the site's KV config (admin-path KV writes only).
 */
import { DomainCreate, InviteCreate, Role, SiteCreate, SiteUpdate } from '@masterpress/shared/schemas';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import * as z from 'zod';
import { createInvite, inviteUrl } from '../auth/invites';
import { revokeAllSessions } from '../auth/sessions';
import { bootstrapStatements } from '../core/bootstrap';
import { attachDomain, canAttach, detachDomain, workerName } from '../core/cf-domains';
import { normalizeHost, publishSiteConfig } from '../core/site';
import { databaseSizes, FREE_LIMITS } from '../core/usage';
import { versionStore } from '../core/version-store';
import { bumpStatement, parseVersionsRow } from '../core/versions';
import { shardBinding, shardNames } from '../db/shards';
import { inviteMail, mailReady, sendMail } from '../lib/email';
import { clock } from '../lib/time';
import { type AppEnv, audit, type Ctx, readJson, requireSuperadmin } from './context';

export const networkRoutes = new Hono<AppEnv>();
networkRoutes.use('*', requireSuperadmin);

const idParam = (c: Ctx, name = 'id') => {
  const v = c.req.param(name);
  if (!v || !/^\d{1,12}$/.test(v)) throw new HTTPException(404, { message: 'Not found' });
  return Number(v);
};

const SITE_FIELDS =
  'id, handle, name, status, shard, theme, locale, timezone, content_version AS contentVersion, created_at AS createdAt, updated_at AS updatedAt';

async function getSite(c: Ctx, id: number) {
  const site = await c
    .get('cdb')
    .prepare(`SELECT ${SITE_FIELDS} FROM sites WHERE id = ? AND deleted_at IS NULL`)
    .bind(id)
    .first<{ id: number; shard: string; name: string }>();
  if (!site) throw new HTTPException(404, { message: 'Site not found' });
  return site;
}

function hostAllowed(c: Ctx, hostname: string) {
  const h = normalizeHost(hostname);
  if (!h) throw new HTTPException(400, { message: 'Invalid hostname' });
  if (h === normalizeHost(c.env.ADMIN_HOST) || h === normalizeHost(c.env.MEDIA_HOST)) {
    throw new HTTPException(400, { message: 'That hostname is reserved for the admin or media host' });
  }
  return h;
}

// ───────────── sites ─────────────
/** Bound content databases with their size and site count, for the shard choice when creating a site. */
networkRoutes.get('/shards', async (c) => {
  const [sizes, counts] = await Promise.all([
    databaseSizes(c.env),
    c
      .get('cdb')
      .prepare('SELECT shard, COUNT(*) AS n FROM sites WHERE deleted_at IS NULL GROUP BY shard')
      .all<{ shard: string; n: number }>(),
  ]);
  const n = new Map(counts.results.map((r) => [r.shard, r.n]));
  return c.json({
    limitBytes: FREE_LIMITS.d1DatabaseBytes,
    shards: sizes.map((s) => ({ name: s.binding, bytes: s.bytes, sites: n.get(s.binding) ?? 0 })),
  });
});

networkRoutes.get('/sites', async (c) => {
  const { results } = await c
    .get('cdb')
    .prepare(
      `SELECT ${SITE_FIELDS.replace(/(^|, )(\w+)/g, '$1s.$2')},
        (SELECT hostname FROM domains d WHERE d.site_id = s.id AND d.is_primary = 1) AS primaryHost
       FROM sites s WHERE s.deleted_at IS NULL ORDER BY s.name LIMIT 500`,
    )
    .all();
  return c.json({ sites: results });
});

networkRoutes.post('/sites', async (c) => {
  const input = await readJson(c, SiteCreate);
  const host = input.primaryHostname ? hostAllowed(c, input.primaryHostname) : null;
  const db = c.get('cdb');
  const now = clock.now();
  const dup = await db.prepare('SELECT 1 FROM sites WHERE handle = ?').bind(input.handle).first();
  if (dup) throw new HTTPException(409, { message: 'A site with that handle already exists' });
  if (host && (await db.prepare('SELECT 1 FROM domains WHERE hostname = ?').bind(host).first())) {
    throw new HTTPException(409, { message: 'That hostname is already attached to a site' });
  }
  let content: D1Database;
  try {
    content = shardBinding(c.env, input.shard);
  } catch {
    throw new HTTPException(400, {
      message: `${input.shard} is not bound in wrangler.jsonc (see pnpm shard)`,
    });
  }
  const site = await db
    .prepare(
      `INSERT INTO sites (handle, name, theme, locale, timezone, shard, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id, shard`,
    )
    .bind(input.handle, input.name, input.theme, input.locale, input.timezone, input.shard, now, now)
    .first<{ id: number; shard: string }>();
  if (!site) throw new HTTPException(500, { message: 'Could not create site' });

  // Control rows (sites, domains) live in DB; the site's content lives in its shard. Two databases
  // cannot share a transaction, so a failed content bootstrap removes the site row again.
  try {
    await content.batch(bootstrapStatements(content, site.id, now));
  } catch (e) {
    await db.prepare('DELETE FROM sites WHERE id = ?').bind(site.id).run();
    throw e;
  }
  if (host)
    await db
      .prepare(
        "INSERT INTO domains (site_id, hostname, is_primary, kind, status, created_at) VALUES (?, ?, 1, 'custom', 'pending', ?)",
      )
      .bind(site.id, host, now)
      .run();
  await publishSiteConfig(c.env, site.id);
  await audit(c, {
    siteId: site.id,
    action: 'site.create',
    entityType: 'site',
    entityId: site.id,
    meta: { handle: input.handle, host, shard: input.shard },
  });
  return c.json({ site: await getSite(c, site.id) }, 201);
});

networkRoutes.get('/sites/:id', async (c) => {
  const site = await getSite(c, idParam(c));
  const { results: domains } = await c
    .get('cdb')
    .prepare(
      'SELECT id, hostname, is_primary AS isPrimary, kind, status, created_at AS createdAt FROM domains WHERE site_id = ? ORDER BY is_primary DESC, hostname',
    )
    .bind(site.id)
    .all();
  return c.json({ site, domains });
});

networkRoutes.patch('/sites/:id', async (c) => {
  const id = idParam(c);
  await getSite(c, id);
  const input = await readJson(c, SiteUpdate);
  const cols: Record<string, unknown> = {
    name: input.name,
    status: input.status,
    theme: input.theme,
    locale: input.locale,
    timezone: input.timezone,
  };
  const set = Object.entries(cols).filter(([, v]) => v !== undefined);
  if (!set.length) throw new HTTPException(400, { message: 'Nothing to update' });
  const db = c.get('cdb');
  const now = clock.now();
  const bump = bumpStatement(id, { generation: true, config: true }, now);
  const [, bumped] = await db.batch([
    db
      .prepare(`UPDATE sites SET ${set.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`)
      .bind(...set.map(([, v]) => v), id),
    db.prepare(bump.sql).bind(...bump.params),
  ]);
  const row = bumped?.results[0] as { cv: number; lv: string; gen: number; cfg: number } | undefined;
  if (row) versionStore.observe(id, parseVersionsRow(row));
  await publishSiteConfig(c.env, id);
  await audit(c, {
    siteId: id,
    action: 'site.update',
    entityType: 'site',
    entityId: id,
    meta: Object.fromEntries(set),
  });
  return c.json({ site: await getSite(c, id) });
});

/** Soft delete: the site stops resolving immediately; content is purged by the nightly job. */
networkRoutes.delete('/sites/:id', async (c) => {
  const id = idParam(c);
  await getSite(c, id);
  const confirm = c.req.query('confirm');
  const site = await c
    .get('cdb')
    .prepare('SELECT handle FROM sites WHERE id = ?')
    .bind(id)
    .first<{ handle: string }>();
  if (confirm !== site?.handle)
    throw new HTTPException(400, { message: 'Pass ?confirm=<site handle> to delete' });
  await c
    .get('cdb')
    .prepare('UPDATE sites SET deleted_at = ?, status = ? WHERE id = ?')
    .bind(clock.now(), 'archived', id)
    .run();
  await publishSiteConfig(c.env, id);
  await audit(c, { siteId: id, action: 'site.delete', entityType: 'site', entityId: id });
  return c.json({ ok: true });
});

// ───────────── domains ─────────────
networkRoutes.post('/sites/:id/domains', async (c) => {
  const siteId = idParam(c);
  await getSite(c, siteId);
  const input = await readJson(c, DomainCreate);
  const host = hostAllowed(c, input.hostname);
  const db = c.get('cdb');
  const now = clock.now();
  if (await db.prepare('SELECT 1 FROM domains WHERE hostname = ?').bind(host).first()) {
    throw new HTTPException(409, { message: 'That hostname is already attached to a site' });
  }
  const hasPrimary = await db
    .prepare('SELECT 1 FROM domains WHERE site_id = ? AND is_primary = 1')
    .bind(siteId)
    .first();
  const primary = input.isPrimary || !hasPrimary;
  const stmts: D1PreparedStatement[] = [];
  if (primary)
    stmts.push(
      db.prepare('UPDATE domains SET is_primary = 0 WHERE site_id = ? AND is_primary = 1').bind(siteId),
    );
  stmts.push(
    db
      .prepare(
        "INSERT INTO domains (site_id, hostname, is_primary, kind, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)",
      )
      .bind(siteId, host, primary ? 1 : 0, input.kind, now),
  );
  if (primary) {
    const b = bumpStatement(siteId, { generation: true, config: true }, now);
    stmts.push(db.prepare(b.sql).bind(...b.params)); // canonical URLs change everywhere
  }
  await db.batch(stmts);
  await publishSiteConfig(c.env, siteId);
  await audit(c, { siteId, action: 'domain.add', entityType: 'domain', entityId: host, meta: { primary } });
  const connect = await connectHost(c, siteId, host);
  return c.json(
    {
      hostname: host,
      isPrimary: primary,
      status: connect.state === 'connected' ? 'active' : 'pending',
      connect,
    },
    201,
  );
});

/** Asks Cloudflare to route the hostname here (when a token is set) and remembers the outcome. */
async function connectHost(c: Ctx, siteId: number, host: string) {
  const r = await attachDomain(c.env, host);
  if (r.state !== 'manual') {
    await c
      .get('cdb')
      .prepare('UPDATE domains SET status = ? WHERE site_id = ? AND hostname = ?')
      .bind(r.state === 'connected' ? 'active' : 'pending', siteId, host)
      .run();
    await audit(c, {
      siteId,
      action: 'domain.connect',
      entityType: 'domain',
      entityId: host,
      meta: r,
    });
  }
  return r;
}

networkRoutes.post('/sites/:id/domains/:domainId/connect', async (c) => {
  const siteId = idParam(c);
  const d = await c
    .get('cdb')
    .prepare('SELECT hostname FROM domains WHERE id = ? AND site_id = ?')
    .bind(idParam(c, 'domainId'), siteId)
    .first<{ hostname: string }>();
  if (!d) throw new HTTPException(404, { message: 'Domain not found' });
  return c.json({ connect: await connectHost(c, siteId, d.hostname) });
});

/** Which optional helpers are switched on, so the admin can show the right instructions. */
networkRoutes.get('/features', (c) =>
  c.json({ email: mailReady(c.env), domains: canAttach(c.env), worker: workerName(c.env) }),
);

networkRoutes.post('/sites/:id/domains/:domainId/primary', async (c) => {
  const siteId = idParam(c);
  const domainId = idParam(c, 'domainId');
  const db = c.get('cdb');
  const d = await db
    .prepare('SELECT hostname FROM domains WHERE id = ? AND site_id = ?')
    .bind(domainId, siteId)
    .first<{ hostname: string }>();
  if (!d) throw new HTTPException(404, { message: 'Domain not found' });
  const now = clock.now();
  const b = bumpStatement(siteId, { generation: true, config: true }, now);
  await db.batch([
    db.prepare('UPDATE domains SET is_primary = 0 WHERE site_id = ? AND is_primary = 1').bind(siteId),
    db.prepare('UPDATE domains SET is_primary = 1 WHERE id = ? AND site_id = ?').bind(domainId, siteId),
    db.prepare(b.sql).bind(...b.params),
  ]);
  await publishSiteConfig(c.env, siteId);
  await audit(c, { siteId, action: 'domain.primary', entityType: 'domain', entityId: d.hostname });
  return c.json({ ok: true });
});

networkRoutes.delete('/sites/:id/domains/:domainId', async (c) => {
  const siteId = idParam(c);
  const domainId = idParam(c, 'domainId');
  const db = c.get('cdb');
  const d = await db
    .prepare('DELETE FROM domains WHERE id = ? AND site_id = ? RETURNING hostname, is_primary')
    .bind(domainId, siteId)
    .first<{ hostname: string; is_primary: number }>();
  if (!d) throw new HTTPException(404, { message: 'Domain not found' });
  if (d.is_primary) {
    // Promote the oldest remaining domain, if any.
    await db
      .prepare(
        'UPDATE domains SET is_primary = 1 WHERE id = (SELECT id FROM domains WHERE site_id = ? ORDER BY created_at, id LIMIT 1)',
      )
      .bind(siteId)
      .run();
  }
  await publishSiteConfig(c.env, siteId, [d.hostname]);
  const release = await detachDomain(c.env, d.hostname);
  await audit(c, { siteId, action: 'domain.remove', entityType: 'domain', entityId: d.hostname });
  return c.json({ ok: true, release });
});

// ───────────── users ─────────────
networkRoutes.get('/users', async (c) => {
  const q = (c.req.query('q') ?? '').trim().toLowerCase().slice(0, 100);
  const db = c.get('cdb');
  const stmt = q
    ? db
        .prepare(
          `SELECT id, email, display_name AS displayName, is_superadmin AS isSuperadmin, status, last_login_at AS lastLoginAt
           FROM users WHERE email >= ? AND email < ? ORDER BY email LIMIT 100`,
        )
        .bind(q, `${q}￿`)
    : db.prepare(
        'SELECT id, email, display_name AS displayName, is_superadmin AS isSuperadmin, status, last_login_at AS lastLoginAt FROM users ORDER BY email LIMIT 100',
      );
  const { results } = await stmt.all();
  return c.json({ users: results });
});

const UserPatch = z
  .object({
    status: z.enum(['active', 'disabled']).optional(),
    isSuperadmin: z.boolean().optional(),
    displayName: z.string().trim().min(1).max(80).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

/** One user: the sites they work on and how they can sign in. */
networkRoutes.get('/users/:id', async (c) => {
  const id = idParam(c);
  const db = c.get('cdb');
  const [user, sites] = await Promise.all([
    db
      .prepare(
        `SELECT id, email, display_name AS displayName, is_superadmin AS isSuperadmin, status, last_login_at AS lastLoginAt,
           password_hash IS NOT NULL AS hasPassword, (SELECT COUNT(*) FROM passkeys WHERE user_id = users.id) AS passkeys
         FROM users WHERE id = ?`,
      )
      .bind(id)
      .first(),
    db
      .prepare(
        `SELECT s.id, s.name, m.role FROM memberships m JOIN sites s ON s.id = m.site_id
         WHERE m.user_id = ? AND s.deleted_at IS NULL ORDER BY s.name LIMIT 200`,
      )
      .bind(id)
      .all(),
  ]);
  if (!user) throw new HTTPException(404, { message: 'User not found' });
  return c.json({ user, sites: sites.results });
});

/** Gives an existing user a role on a site, or removes them from it (role: null). */
networkRoutes.put('/users/:id/sites/:siteId', async (c) => {
  const userId = idParam(c);
  const siteId = idParam(c, 'siteId');
  await getSite(c, siteId);
  const { role } = await readJson(c, z.object({ role: Role.nullable() }));
  const db = c.get('cdb');
  if (role) {
    const row = await db
      .prepare(
        `INSERT INTO memberships (site_id, user_id, role, created_at) SELECT ?1, id, ?3, ?4 FROM users WHERE id = ?2
         ON CONFLICT (site_id, user_id) DO UPDATE SET role = excluded.role RETURNING user_id`,
      )
      .bind(siteId, userId, role, clock.now())
      .first();
    if (!row) throw new HTTPException(404, { message: 'User not found' });
  } else {
    await db.prepare('DELETE FROM memberships WHERE site_id = ? AND user_id = ?').bind(siteId, userId).run();
  }
  await audit(c, {
    siteId,
    action: role ? 'member.role' : 'member.remove',
    entityType: 'user',
    entityId: userId,
    meta: { role },
  });
  return c.json({ ok: true });
});

networkRoutes.patch('/users/:id', async (c) => {
  const id = idParam(c);
  const me = c.get('user')!;
  const input = await readJson(c, UserPatch);
  if (id === me.userId && (input.status === 'disabled' || input.isSuperadmin === false)) {
    throw new HTTPException(400, { message: 'You cannot disable or demote yourself' });
  }
  const db = c.get('cdb');
  const row = await db
    .prepare(
      `UPDATE users SET status = COALESCE(?, status), is_superadmin = COALESCE(?, is_superadmin), display_name = COALESCE(?, display_name)
       WHERE id = ? RETURNING id, email, status, is_superadmin AS isSuperadmin`,
    )
    .bind(
      input.status ?? null,
      input.isSuperadmin === undefined ? null : input.isSuperadmin ? 1 : 0,
      input.displayName ?? null,
      id,
    )
    .first();
  if (!row) throw new HTTPException(404, { message: 'User not found' });
  if (input.status === 'disabled') await revokeAllSessions(db, id);
  if (input.displayName) await renameAuthor(c, id, input.displayName);
  await audit(c, { action: 'user.update', entityType: 'user', entityId: id, meta: input });
  return c.json({ user: row });
});

/**
 * Bylines, author archives, feeds and JSON-LD read the per-site `authors` row, not `users`: copy a new
 * display name to every shard and re-render the sites concerned (one generation bump each; renames are rare).
 */
async function renameAuthor(c: Ctx, userId: number, name: string) {
  const now = clock.now();
  const sites: number[] = [];
  for (const shard of shardNames(c.env)) {
    const { results } = await shardBinding(c.env, shard)
      .prepare(
        'UPDATE authors SET display_name = ? WHERE user_id = ? AND display_name != ? RETURNING site_id AS siteId',
      )
      .bind(name, userId, name)
      .all<{ siteId: number }>();
    sites.push(...results.map((r) => r.siteId));
  }
  if (!sites.length) return;
  const db = c.get('cdb');
  await db.batch(
    sites.map((siteId) => {
      const b = bumpStatement(siteId, { generation: true }, now);
      return db.prepare(b.sql).bind(...b.params);
    }),
  );
}

// ───────────── invites (any site, or superadmin) ─────────────
networkRoutes.post('/invites', async (c) => {
  const input = await readJson(c, InviteCreate);
  const site = input.siteId ? await getSite(c, input.siteId) : null;
  const inv = await createInvite(c.get('cdb'), {
    email: input.email,
    siteId: input.siteId ?? null,
    role: input.role ?? null,
    isSuperadmin: input.isSuperadmin,
    createdBy: c.get('user')!.userId,
  });
  await audit(c, {
    siteId: input.siteId ?? null,
    action: 'invite.create',
    entityType: 'invite',
    entityId: inv.hash.slice(0, 12),
    meta: { email: input.email, role: input.role, superadmin: input.isSuperadmin },
  });
  const url = inviteUrl(normalizeHost(c.env.ADMIN_HOST) ?? c.env.ADMIN_HOST, inv.token);
  const emailed = await sendMail(
    c.env,
    inviteMail(input.email, site?.name ?? null, input.role ?? (input.isSuperadmin ? 'owner' : null), url),
  );
  return c.json({ url, expiresAt: inv.expiresAt, emailed }, 201);
});

networkRoutes.get('/audit', async (c) => {
  const before = Number(c.req.query('before') ?? 0) || Number.MAX_SAFE_INTEGER;
  const siteId = Number(c.req.query('site') ?? 0);
  const db = c.get('cdb');
  const { results } = await (siteId
    ? db
        .prepare(
          'SELECT * FROM audit_log WHERE site_id = ? AND created_at < ? ORDER BY created_at DESC LIMIT 100',
        )
        .bind(siteId, before)
    : db.prepare('SELECT * FROM audit_log WHERE id < ? ORDER BY id DESC LIMIT 100').bind(before)
  ).all();
  return c.json({ entries: results });
});
