/**
 * Consent API behind the /admin/connect page, and the "Connected AI apps" list on the account page.
 * The authorization request is validated again on every call: the page only ever echoes what the app
 * sent, never decides anything.
 */
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import * as z from 'zod';
import { AUTHORIZE_PARAMS, validateAuthorize, withParams } from '../oauth/authorize';
import { ACCESS_LEVELS, issuer, levelOf, SCOPES, scopesOf } from '../oauth/config';
import { issueCode, OAUTH_SQL, revokeGrant, upsertGrant } from '../oauth/tokens';
import { type AppEnv, audit, type Ctx, readJson, requireUser } from './context';

export const oauthApiRoutes = new Hono<AppEnv>();
oauthApiRoutes.use('*', requireUser);

const Decision = z.object({
  /** The authorization request's query string, as the consent page received it. */
  params: z.string().max(8000),
  access: z.enum(ACCESS_LEVELS).optional(),
});

function paramsFrom(raw: string): URLSearchParams {
  const p = new URLSearchParams(raw.startsWith('?') ? raw.slice(1) : raw);
  const out = new URLSearchParams();
  for (const k of AUTHORIZE_PARAMS) for (const v of p.getAll(k)) out.append(k, v);
  return out;
}

async function validated(c: Ctx, raw: string) {
  const r = await validateAuthorize(c.env, c.get('cdb'), c.req.url, paramsFrom(raw));
  if (!r.ok && r.fatal) throw new HTTPException(400, { message: r.error });
  return r;
}

oauthApiRoutes.get('/request', async (c) => {
  const r = await validated(c, new URL(c.req.url).search);
  if (!r.ok) return c.json({ redirect: r.redirect });
  const { client, redirectUri, scopes } = r.req;
  const target = new URL(redirectUri);
  return c.json({
    client: {
      name: client.name,
      uri: client.uri,
      // A metadata-document app is identified by a web address it controls; a registered one is not.
      verifiedHost: client.kind === 'cimd' ? new URL(client.id).host : null,
    },
    redirectTo:
      target.protocol === 'https:' || target.protocol === 'http:' ? target.host : `${target.protocol}//`,
    scopes: scopes.map((s) => ({ id: s, description: SCOPES[s] })),
    /** The most the app asked for; the person may grant less. */
    level: levelOf(scopes),
  });
});

oauthApiRoutes.post('/approve', async (c) => {
  const body = await readJson(c, Decision);
  const r = await validated(c, body.params);
  if (!r.ok) return c.json({ redirect: r.redirect });
  const user = c.get('user')!;
  // Never more than the app asked for.
  const asked = ACCESS_LEVELS.indexOf(levelOf(r.req.scopes));
  const scopes = scopesOf(ACCESS_LEVELS[Math.min(asked, ACCESS_LEVELS.indexOf(body.access ?? 'read'))]!);
  const db = c.get('cdb');
  const grantId = await upsertGrant(db, {
    userId: user.userId,
    clientId: r.req.client.id,
    scopes,
    resource: r.req.resource,
  });
  const code = await issueCode(db, grantId, r.req.redirectUri, r.req.codeChallenge);
  await audit(c, {
    action: 'oauth.authorize',
    entityType: 'oauth_grant',
    entityId: grantId,
    meta: { client: r.req.client.name, clientId: r.req.client.id.slice(0, 200), scope: scopes.join(' ') },
  });
  return c.json({
    redirect: withParams(r.req.redirectUri, { code, state: r.req.state, iss: issuer(c.env, c.req.url) }),
  });
});

oauthApiRoutes.post('/deny', async (c) => {
  const body = await readJson(c, Decision);
  const r = await validated(c, body.params);
  if (!r.ok) return c.json({ redirect: r.redirect });
  return c.json({
    redirect: withParams(r.req.redirectUri, {
      error: 'access_denied',
      error_description: 'The user declined',
      state: r.req.state,
      iss: issuer(c.env, c.req.url),
    }),
  });
});

oauthApiRoutes.get('/grants', async (c) => {
  const { results } = await c.get('cdb').prepare(OAUTH_SQL.listGrants).bind(c.get('user')!.userId).all<{
    id: number;
    scope: string;
    createdAt: number;
    lastUsedAt: number | null;
    clientId: string;
    clientName: string;
    clientUri: string | null;
    clientKind: 'cimd' | 'dcr';
  }>();
  return c.json({
    grants: results.map((g) => ({
      id: g.id,
      name: g.clientName,
      uri: g.clientUri,
      verifiedHost: g.clientKind === 'cimd' ? new URL(g.clientId).host : null,
      access: levelOf(g.scope.split(' ')),
      createdAt: g.createdAt,
      lastUsedAt: g.lastUsedAt,
    })),
  });
});

oauthApiRoutes.delete('/grants/:id{[0-9]{1,12}}', async (c) => {
  const id = Number(c.req.param('id'));
  const db = c.get('cdb');
  const g = await db
    .prepare(OAUTH_SQL.grantOwner)
    .bind(id, c.get('user')!.userId)
    .first<{ id: number; clientId: string; clientName: string }>();
  if (!g) throw new HTTPException(404, { message: 'Not found' });
  await revokeGrant(db, g.id);
  await audit(c, {
    action: 'oauth.revoke',
    entityType: 'oauth_grant',
    entityId: g.id,
    meta: { client: g.clientName },
  });
  return c.json({ ok: true });
});
