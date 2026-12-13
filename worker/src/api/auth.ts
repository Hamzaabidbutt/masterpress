/**
 * Authentication (ARCHITECTURE §2 Auth, §6.11): email + password, with passkeys as an optional second method.
 *  - Password login: PBKDF2 + server-side pepper (auth/password.ts), throttled per IP and per account,
 *    with one generic error for unknown email, wrong password and disabled account.
 *  - Passkey login is usernameless (discoverable credentials, user verification required).
 *  - The WebAuthn challenge lives in a signed, purpose-bound, 5-minute HttpOnly cookie: no D1 write
 *    for an unauthenticated request until verification succeeds.
 *  - Accounts are created only through one-time invites (CLI bootstrap or admin UI).
 */
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import * as z from 'zod';
import { auditStatement } from '../auth/audit';
import { sha256Hex } from '../auth/crypto';
import { hashPassword, MAX_LENGTH, passwordProblem, verifyPassword } from '../auth/password';
import { createSession, revokeSession, SESSION_COOKIE, SESSION_TTL } from '../auth/sessions';
import { signPayload, verifyPayload } from '../auth/signed';
import { AUTH_RULES, hit } from '../auth/throttle';
import { clock } from '../lib/time';
import {
  type AppEnv,
  adminOrigins,
  audit,
  type Ctx,
  clientIpHash,
  readJson,
  requireUser,
  rpId,
} from './context';

const CHALLENGE_COOKIE = '__Host-mp_chal';
const CHALLENGE_TTL = 300;
const RP_NAME = 'masterPress';

const Credential = z.object({
  id: z.string().min(1).max(1024),
  rawId: z.string().min(1).max(1024),
  type: z.literal('public-key'),
  response: z.record(z.string(), z.unknown()),
  clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
  authenticatorAttachment: z.string().optional(),
});
const LoginVerify = z.object({ response: Credential });
const InviteOptions = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
const InviteVerify = InviteOptions.extend({
  displayName: z.string().trim().min(1).max(80).optional(),
  nickname: z.string().trim().max(60).optional(),
  response: Credential,
});
const Password = z.string().min(1).max(MAX_LENGTH);
const PasswordLogin = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: Password,
});
const InvitePassword = InviteOptions.extend({
  displayName: z.string().trim().min(1).max(80).optional(),
  password: Password,
});
const ChangePassword = z.object({ currentPassword: Password.optional(), newPassword: Password });
const AddVerify = z.object({ nickname: z.string().trim().max(60).optional(), response: Credential });

const cookieOpts = { secure: true, httpOnly: true, sameSite: 'Strict', path: '/' } as const;

async function throttle(c: Ctx, scope: keyof typeof AUTH_RULES) {
  const ip = (await clientIpHash(c)) ?? 'unknown';
  const wait = await hit(c.get('cdb'), `${scope}:${ip}`, AUTH_RULES[scope]);
  if (wait > 0) {
    c.header('retry-after', String(wait));
    throw new HTTPException(429, { message: 'Too many attempts, try again later' });
  }
}

async function setChallenge(c: Ctx, purpose: string, data: Record<string, unknown>) {
  setCookie(c, CHALLENGE_COOKIE, await signPayload(c.env.SESSION_SECRET, purpose, data, CHALLENGE_TTL), {
    ...cookieOpts,
    maxAge: CHALLENGE_TTL,
  });
}

async function takeChallenge<T extends Record<string, unknown>>(c: Ctx, purpose: string) {
  const data = await verifyPayload<T & { c: string }>(
    c.env.SESSION_SECRET,
    purpose,
    getCookie(c, CHALLENGE_COOKIE),
  );
  deleteCookie(c, CHALLENGE_COOKIE, cookieOpts);
  if (!data) throw new HTTPException(400, { message: 'Challenge expired, please try again' });
  return data;
}

/**
 * Challenges are stateless (signed cookie), so burn each one on success: a captured cookie+assertion
 * pair can't be replayed even with authenticators whose signature counter is always 0.
 */
async function burnChallenge(c: Ctx, challenge: string) {
  const row = await c
    .get('cdb')
    .prepare(
      'INSERT INTO auth_throttle (key, window_start, attempts) VALUES (?, ?, 0) ON CONFLICT (key) DO NOTHING RETURNING key',
    )
    .bind(`chal:${await sha256Hex(challenge)}`, clock.now())
    .first();
  if (!row) throw new HTTPException(400, { message: 'Challenge already used, please try again' });
}

async function startSession(c: Ctx, userId: number) {
  const { token } = await createSession(c.get('cdb'), userId, {
    ipHash: await clientIpHash(c),
    userAgent: c.req.header('user-agent') ?? null,
  });
  setCookie(c, SESSION_COOKIE, token, { ...cookieOpts, maxAge: SESSION_TTL });
}

/** Stable per-email WebAuthn user handle, so re-registering on one authenticator replaces, not piles up. */
async function userHandle(email: string) {
  const hex = await sha256Hex(`mp-user:${email.toLowerCase()}`);
  return new Uint8Array(hex.match(/../g)!.map((h) => Number.parseInt(h, 16)));
}

function credentialRow(info: {
  credential: { id: string; publicKey: Uint8Array; counter: number; transports?: string[] };
  aaguid: string;
  credentialBackedUp: boolean;
}) {
  return [
    info.credential.id,
    info.credential.publicKey,
    info.credential.counter,
    info.credential.transports ? JSON.stringify(info.credential.transports) : null,
    info.aaguid,
    info.credentialBackedUp ? 1 : 0,
  ] as const;
}

const INSERT_PASSKEY =
  'INSERT INTO passkeys (id, user_id, public_key, sign_count, transports, aaguid, backed_up, nickname, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)';

export const authRoutes = new Hono<AppEnv>();

// ───────────── login ─────────────
authRoutes.post('/login/options', async (c) => {
  await throttle(c, 'ip');
  const options = await generateAuthenticationOptions({
    rpID: rpId(c.env),
    userVerification: 'required',
    timeout: 60_000,
  });
  await setChallenge(c, 'login', { c: options.challenge });
  return c.json(options);
});

authRoutes.post('/login/verify', async (c) => {
  await throttle(c, 'ip');
  const body = await readJson(c, LoginVerify);
  const chal = await takeChallenge(c, 'login');
  const db = c.get('cdb');
  const pk = await db
    .prepare(
      `SELECT p.id, p.user_id, p.public_key, p.sign_count, p.transports
       FROM passkeys p JOIN users u ON u.id = p.user_id WHERE p.id = ? AND u.status = 'active'`,
    )
    .bind(body.response.id)
    .first<{
      id: string;
      user_id: number;
      public_key: ArrayBuffer;
      sign_count: number;
      transports: string | null;
    }>();
  const fail = () => new HTTPException(401, { message: 'Passkey not recognised' });
  if (!pk) throw fail();

  let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
  try {
    verification = await verifyAuthenticationResponse({
      response: body.response as unknown as AuthenticationResponseJSON,
      expectedChallenge: chal.c,
      expectedOrigin: adminOrigins(c.env, c.req.url),
      expectedRPID: rpId(c.env),
      requireUserVerification: true,
      credential: {
        id: pk.id,
        publicKey: new Uint8Array(pk.public_key),
        counter: pk.sign_count,
        transports: pk.transports ? (JSON.parse(pk.transports) as string[]) : undefined,
      },
    });
  } catch {
    throw fail();
  }
  if (!verification.verified) throw fail();
  await burnChallenge(c, chal.c);

  await db.batch([
    db
      .prepare('UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?')
      .bind(verification.authenticationInfo.newCounter, clock.now(), pk.id),
    auditStatement(db, { userId: pk.user_id, action: 'auth.login', ipHash: await clientIpHash(c) }),
  ]);
  await startSession(c, pk.user_id);
  return c.json({ ok: true });
});

authRoutes.post('/login/password', async (c) => {
  await throttle(c, 'ip');
  const { email, password } = await readJson(c, PasswordLogin);
  const db = c.get('cdb');
  const wait = await hit(db, `account:${await sha256Hex(email)}`, AUTH_RULES.account);
  if (wait > 0) {
    c.header('retry-after', String(wait));
    throw new HTTPException(429, { message: 'Too many attempts for this account, try again later' });
  }
  const user = await db
    .prepare("SELECT id, password_hash FROM users WHERE email = ? AND status = 'active'")
    .bind(email)
    .first<{ id: number; password_hash: string | null }>();
  const res = await verifyPassword(c.env, user?.password_hash ?? null, password);
  if (!user || !res.ok) throw new HTTPException(401, { message: 'Email or password is incorrect' });
  const stmts = [
    auditStatement(db, {
      userId: user.id,
      action: 'auth.login',
      meta: { method: 'password' },
      ipHash: await clientIpHash(c),
    }),
  ];
  if (res.needsRehash)
    stmts.push(
      db
        .prepare('UPDATE users SET password_hash = ? WHERE id = ?')
        .bind(await hashPassword(c.env, password), user.id),
    );
  await db.batch(stmts);
  await startSession(c, user.id);
  return c.json({ ok: true });
});

authRoutes.post('/logout', async (c) => {
  const u = c.get('user');
  if (u) {
    await revokeSession(c.get('cdb'), u.sessionId);
    await audit(c, { action: 'auth.logout' });
  }
  deleteCookie(c, SESSION_COOKIE, cookieOpts);
  return c.json({ ok: true });
});

// ───────────── invites (account creation / recovery) ─────────────
async function liveInvite(c: Ctx, token: string) {
  const hash = await sha256Hex(token);
  const inv = await c
    .get('cdb')
    .prepare(
      'SELECT token_hash, email FROM invites WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?',
    )
    .bind(hash, clock.now())
    .first<{ token_hash: string; email: string }>();
  if (!inv) throw new HTTPException(410, { message: 'This invite link is invalid or has expired' });
  return inv;
}

authRoutes.post('/invite/options', async (c) => {
  await throttle(c, 'invite');
  const { token } = await readJson(c, InviteOptions);
  const inv = await liveInvite(c, token);
  const { results: existing } = await c
    .get('cdb')
    .prepare('SELECT p.id, p.transports FROM passkeys p JOIN users u ON u.id = p.user_id WHERE u.email = ?')
    .bind(inv.email)
    .all<{ id: string; transports: string | null }>();
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: rpId(c.env),
    userName: inv.email,
    userID: await userHandle(inv.email),
    attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    excludeCredentials: existing.map((p) => ({
      id: p.id,
      transports: p.transports ? (JSON.parse(p.transports) as string[]) : undefined,
    })),
    timeout: 120_000,
  });
  await setChallenge(c, 'register', { c: options.challenge, inv: inv.token_hash });
  return c.json({ email: inv.email, options });
});

authRoutes.post('/invite/verify', async (c) => {
  await throttle(c, 'invite');
  const body = await readJson(c, InviteVerify);
  const hash = await sha256Hex(body.token);
  const chal = await takeChallenge<{ inv: string }>(c, 'register');
  if (chal.inv !== hash) throw new HTTPException(400, { message: 'Challenge does not match this invite' });
  await liveInvite(c, body.token);

  let reg: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
  try {
    reg = await verifyRegistrationResponse({
      response: body.response as unknown as RegistrationResponseJSON,
      expectedChallenge: chal.c,
      expectedOrigin: adminOrigins(c.env, c.req.url),
      expectedRPID: rpId(c.env),
      requireUserVerification: true,
    });
  } catch (e) {
    throw new HTTPException(400, { message: `Passkey registration failed: ${(e as Error).message}` });
  }
  if (!reg.verified) throw new HTTPException(400, { message: 'Passkey registration failed' });
  await burnChallenge(c, chal.c);

  return acceptInvite(c, hash, body.displayName, {
    passkey: [...credentialRow(reg.registrationInfo), body.nickname ?? null],
  });
});

type Credential = {
  /** [id, publicKey, counter, transports, aaguid, backedUp, nickname] */
  passkey?: readonly [string, Uint8Array, number, string | null, string, number, string | null];
  passwordHash?: string;
};

/** Consumes the invite (single use), creates or updates the account with its first credential, and signs in. */
async function acceptInvite(c: Ctx, hash: string, displayName: string | undefined, cred: Credential) {
  const db = c.get('cdb');
  const now = clock.now();
  // Consume first (atomic, single-use); undo if the rest fails.
  const inv = await db
    .prepare(
      'UPDATE invites SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING email, site_id, role, is_superadmin',
    )
    .bind(now, hash, now)
    .first<{ email: string; site_id: number | null; role: string | null; is_superadmin: number }>();
  if (!inv) throw new HTTPException(410, { message: 'This invite link is invalid or has expired' });

  const name = displayName ?? inv.email.split('@')[0]!;
  const userIdSql = '(SELECT id FROM users WHERE email = ?)';
  const stmts = [
    db
      .prepare(
        `INSERT INTO users (email, display_name, is_superadmin, created_at, password_hash, password_changed_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT (email) DO UPDATE SET is_superadmin = MAX(is_superadmin, excluded.is_superadmin), status = 'active',
           password_hash = COALESCE(excluded.password_hash, password_hash),
           password_changed_at = COALESCE(excluded.password_changed_at, password_changed_at)`,
      )
      .bind(
        inv.email,
        name,
        inv.is_superadmin,
        now,
        cred.passwordHash ?? null,
        cred.passwordHash ? now : null,
      ),
  ];
  if (cred.passkey) {
    const [id, ...rest] = cred.passkey;
    stmts.push(
      db
        .prepare(INSERT_PASSKEY.replace('VALUES (?, ?,', `VALUES (?, ${userIdSql},`))
        .bind(id, inv.email, ...rest, now),
    );
  }
  if (inv.site_id && inv.role) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO memberships (site_id, user_id, role, created_at) VALUES (?, ${userIdSql}, ?, ?)
           ON CONFLICT (site_id, user_id) DO UPDATE SET role = excluded.role`,
        )
        .bind(inv.site_id, inv.email, inv.role, now),
    );
  }
  stmts.push(
    db
      .prepare(
        `INSERT INTO audit_log (site_id, user_id, action, entity_type, entity_id, ip_hash, created_at)
         VALUES (?, ${userIdSql}, 'auth.invite_accepted', 'invite', ?, ?, ?)`,
      )
      .bind(inv.site_id, inv.email, hash.slice(0, 12), await clientIpHash(c), now),
  );
  // A recovery invite that sets a password must also end every session that existed before it.
  if (cred.passwordHash)
    stmts.push(db.prepare(`DELETE FROM sessions WHERE user_id = ${userIdSql}`).bind(inv.email));
  try {
    await db.batch(stmts);
  } catch (e) {
    await db.prepare('UPDATE invites SET used_at = NULL WHERE token_hash = ?').bind(hash).run();
    throw new HTTPException(409, { message: `Could not complete sign-up: ${(e as Error).message}` });
  }
  const user = await db
    .prepare('SELECT id FROM users WHERE email = ?')
    .bind(inv.email)
    .first<{ id: number }>();
  await startSession(c, user!.id);
  return c.json({ ok: true });
}

authRoutes.post('/invite/password', async (c) => {
  await throttle(c, 'invite');
  const body = await readJson(c, InvitePassword);
  const inv = await liveInvite(c, body.token);
  const problem = passwordProblem(body.password, inv.email);
  if (problem) throw new HTTPException(422, { message: problem });
  return acceptInvite(c, inv.token_hash, body.displayName, {
    passwordHash: await hashPassword(c.env, body.password),
  });
});

// ───────────── signed-in user ─────────────
authRoutes.get('/me', requireUser, async (c) => {
  const u = c.get('user')!;
  const db = c.get('cdb');
  const sites = u.isSuperadmin
    ? await db
        .prepare(
          `SELECT s.id, s.name, s.handle, COALESCE(m.role, 'admin') AS role FROM sites s
           LEFT JOIN memberships m ON m.site_id = s.id AND m.user_id = ?
           WHERE s.deleted_at IS NULL ORDER BY s.name LIMIT 500`,
        )
        .bind(u.userId)
        .all()
    : await db
        .prepare(
          `SELECT s.id, s.name, s.handle, m.role FROM memberships m JOIN sites s ON s.id = m.site_id
           WHERE m.user_id = ? AND s.deleted_at IS NULL ORDER BY s.name`,
        )
        .bind(u.userId)
        .all();
  return c.json({
    user: { id: u.userId, email: u.email, displayName: u.displayName, isSuperadmin: u.isSuperadmin },
    sites: sites.results,
  });
});

authRoutes.get('/passkeys', requireUser, async (c) => {
  const db = c.get('cdb');
  const uid = c.get('user')!.userId;
  const [{ results }, pw] = await Promise.all([
    db
      .prepare(
        'SELECT id, nickname, backed_up AS backedUp, created_at AS createdAt, last_used_at AS lastUsedAt FROM passkeys WHERE user_id = ? ORDER BY created_at',
      )
      .bind(uid)
      .all(),
    db
      .prepare(
        'SELECT password_hash IS NOT NULL AS has, password_changed_at AS changedAt FROM users WHERE id = ?',
      )
      .bind(uid)
      .first<{ has: number; changedAt: number | null }>(),
  ]);
  return c.json({ passkeys: results, password: { set: !!pw?.has, changedAt: pw?.changedAt ?? null } });
});

/** Sets or changes the password. Changing needs the current one; every other session is signed out. */
authRoutes.put('/password', requireUser, async (c) => {
  const u = c.get('user')!;
  const db = c.get('cdb');
  const body = await readJson(c, ChangePassword);
  const wait = await hit(db, `pwchange:${u.userId}`, AUTH_RULES.pwchange);
  if (wait > 0) {
    c.header('retry-after', String(wait));
    throw new HTTPException(429, { message: 'Too many attempts, try again later' });
  }
  const row = await db
    .prepare('SELECT password_hash FROM users WHERE id = ?')
    .bind(u.userId)
    .first<{ password_hash: string | null }>();
  if (row?.password_hash) {
    const ok = body.currentPassword
      ? (await verifyPassword(c.env, row.password_hash, body.currentPassword)).ok
      : false;
    if (!ok) throw new HTTPException(403, { message: 'Your current password is incorrect' });
  }
  const problem = passwordProblem(body.newPassword, u.email);
  if (problem) throw new HTTPException(422, { message: problem });
  const now = clock.now();
  await db.batch([
    db
      .prepare('UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?')
      .bind(await hashPassword(c.env, body.newPassword), now, u.userId),
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?').bind(u.userId, u.sessionId),
    auditStatement(db, {
      userId: u.userId,
      action: row?.password_hash ? 'auth.password_changed' : 'auth.password_set',
      ipHash: await clientIpHash(c),
    }),
  ]);
  return c.json({ ok: true });
});

authRoutes.post('/passkeys/options', requireUser, async (c) => {
  const u = c.get('user')!;
  const { results } = await c
    .get('cdb')
    .prepare('SELECT id, transports FROM passkeys WHERE user_id = ?')
    .bind(u.userId)
    .all<{ id: string; transports: string | null }>();
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: rpId(c.env),
    userName: u.email,
    userDisplayName: u.displayName,
    userID: await userHandle(u.email),
    attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    excludeCredentials: results.map((p) => ({
      id: p.id,
      transports: p.transports ? (JSON.parse(p.transports) as string[]) : undefined,
    })),
  });
  await setChallenge(c, 'add-passkey', { c: options.challenge, uid: u.userId });
  return c.json(options);
});

authRoutes.post('/passkeys/verify', requireUser, async (c) => {
  const u = c.get('user')!;
  const body = await readJson(c, AddVerify);
  const chal = await takeChallenge<{ uid: number }>(c, 'add-passkey');
  if (chal.uid !== u.userId) throw new HTTPException(400, { message: 'Challenge belongs to another user' });
  let reg: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
  try {
    reg = await verifyRegistrationResponse({
      response: body.response as unknown as RegistrationResponseJSON,
      expectedChallenge: chal.c,
      expectedOrigin: adminOrigins(c.env, c.req.url),
      expectedRPID: rpId(c.env),
      requireUserVerification: true,
    });
  } catch (e) {
    throw new HTTPException(400, { message: `Passkey registration failed: ${(e as Error).message}` });
  }
  if (!reg.verified) throw new HTTPException(400, { message: 'Passkey registration failed' });
  const row = credentialRow(reg.registrationInfo);
  await c
    .get('cdb')
    .prepare(INSERT_PASSKEY)
    .bind(row[0], u.userId, ...row.slice(1), body.nickname ?? null, clock.now())
    .run();
  await audit(c, { action: 'auth.passkey_added', entityType: 'passkey', entityId: row[0].slice(0, 16) });
  return c.json({ ok: true });
});

authRoutes.delete('/passkeys/:id', requireUser, async (c) => {
  const u = c.get('user')!;
  const id = c.req.param('id');
  const db = c.get('cdb');
  // Never remove the last way to sign in: it would lock the account (recovery needs an invite).
  const res = await db
    .prepare(
      `DELETE FROM passkeys WHERE id = ?1 AND user_id = ?2
       AND ((SELECT COUNT(*) FROM passkeys WHERE user_id = ?2) > 1
            OR (SELECT password_hash IS NOT NULL FROM users WHERE id = ?2)) RETURNING id`,
    )
    .bind(id, u.userId)
    .first();
  if (!res)
    throw new HTTPException(409, {
      message: 'Passkey not found, or it is your only way to sign in (set a password first)',
    });
  await audit(c, { action: 'auth.passkey_removed', entityType: 'passkey', entityId: id.slice(0, 16) });
  return c.json({ ok: true });
});
