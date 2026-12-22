/** Site membership management for site admins (capability users.manage) and superadmins. */
import { Role } from '@masterpress/shared/schemas';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import * as z from 'zod';
import { createInvite, inviteUrl } from '../auth/invites';
import { normalizeHost } from '../core/site';
import { inviteMail, sendMail } from '../lib/email';
import { clock } from '../lib/time';
import { type AppEnv, audit, readJson, requireCap } from './context';

export const memberRoutes = new Hono<AppEnv>();

memberRoutes.get('/', (c) => c.json({ site: c.get('site'), actor: c.get('actor') }));

memberRoutes.get('/members', requireCap('users.manage'), async (c) => {
  const { results } = await c
    .get('cdb')
    .prepare(
      `SELECT u.id, u.email, u.display_name AS displayName, u.status, m.role, m.created_at AS since
       FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.site_id = ? ORDER BY u.email LIMIT 500`,
    )
    .bind(c.get('site').id)
    .all();
  return c.json({ members: results });
});

memberRoutes.put('/members/:userId', requireCap('users.manage'), async (c) => {
  const userId = Number(c.req.param('userId'));
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new HTTPException(404, { message: 'Not found' });
  if (userId === c.get('user')!.userId)
    throw new HTTPException(400, { message: 'You cannot change your own role' });
  const { role } = await readJson(c, z.object({ role: Role }));
  const siteId = c.get('site').id;
  // Only existing members can be re-roled here; new people come in through invites.
  const row = await c
    .get('cdb')
    .prepare('UPDATE memberships SET role = ? WHERE site_id = ? AND user_id = ? RETURNING user_id')
    .bind(role, siteId, userId)
    .first();
  if (!row) throw new HTTPException(404, { message: 'Member not found' });
  await audit(c, { siteId, action: 'member.role', entityType: 'user', entityId: userId, meta: { role } });
  return c.json({ ok: true });
});

memberRoutes.delete('/members/:userId', requireCap('users.manage'), async (c) => {
  const userId = Number(c.req.param('userId'));
  if (userId === c.get('user')!.userId)
    throw new HTTPException(400, { message: 'You cannot remove yourself' });
  const siteId = c.get('site').id;
  const row = await c
    .get('cdb')
    .prepare('DELETE FROM memberships WHERE site_id = ? AND user_id = ? RETURNING user_id')
    .bind(siteId, userId)
    .first();
  if (!row) throw new HTTPException(404, { message: 'Member not found' });
  await audit(c, { siteId, action: 'member.remove', entityType: 'user', entityId: userId });
  return c.json({ ok: true });
});

memberRoutes.post('/invites', requireCap('users.manage'), async (c) => {
  const input = await readJson(c, z.object({ email: z.email().max(254), role: Role }));
  const siteId = c.get('site').id;
  const inv = await createInvite(c.get('cdb'), {
    email: input.email,
    siteId,
    role: input.role,
    createdBy: c.get('user')!.userId,
  });
  await audit(c, {
    siteId,
    action: 'invite.create',
    entityType: 'invite',
    entityId: inv.hash.slice(0, 12),
    meta: { email: input.email, role: input.role },
  });
  const url = inviteUrl(normalizeHost(c.env.ADMIN_HOST) ?? c.env.ADMIN_HOST, inv.token);
  const emailed = await sendMail(c.env, inviteMail(input.email, c.get('site').name, input.role, url));
  return c.json({ url, expiresAt: inv.expiresAt, emailed }, 201);
});

memberRoutes.get('/audit', requireCap('users.manage'), async (c) => {
  const before = Number(c.req.query('before') ?? 0) || clock.now() + 1;
  const { results } = await c
    .get('cdb')
    .prepare(
      `SELECT a.id, a.action, a.entity_type AS entityType, a.entity_id AS entityId, a.meta, a.created_at AS createdAt, u.email
       FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
       WHERE a.site_id = ? AND a.created_at < ? ORDER BY a.created_at DESC LIMIT 100`,
    )
    .bind(c.get('site').id, before)
    .all();
  return c.json({ entries: results });
});
