import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { createInvite } from '../../worker/src/auth/invites';
import { hashPassword, passwordProblem, verifyPassword } from '../../worker/src/auth/password';
import { AdminClient } from './authenticator';
import { count } from './helpers';

const newClient = () => new AdminClient(exports.default);
const PW = 'correct horse battery staple';

async function signUpWithPassword(email: string, password = PW, spec: { isSuperadmin?: boolean } = {}) {
  const { token } = await createInvite(env.DB, { email, isSuperadmin: spec.isSuperadmin ?? true });
  const client = newClient();
  const res = await client.json('POST', '/api/v1/auth/invite/password', {
    token,
    displayName: 'Pat',
    password,
  });
  return { client, res, token };
}

const signIn = (client: AdminClient, email: string, password: string) =>
  client.json<{ error?: string }>('POST', '/api/v1/auth/login/password', { email, password });

describe('password hashing', () => {
  it('round-trips, salts every hash and rejects wrong passwords', async () => {
    const a = await hashPassword(env, PW);
    const b = await hashPassword(env, PW);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^pbkdf2-sha256\$20000\$[\w-]{22}\$[\w-]{43}$/);
    expect(await verifyPassword(env, a, PW)).toEqual({ ok: true, needsRehash: false });
    expect((await verifyPassword(env, a, `${PW}!`)).ok).toBe(false);
    expect((await verifyPassword(env, null, PW)).ok).toBe(false);
    expect((await verifyPassword(env, 'garbage', PW)).ok).toBe(false);
  });

  it('keys the hash with the pepper', async () => {
    const h = await hashPassword(env, PW);
    expect((await verifyPassword({ ...env, SESSION_SECRET: 'x'.repeat(40) }, h, PW)).ok).toBe(false);
    expect((await verifyPassword({ ...env, PASSWORD_PEPPER: 'y'.repeat(40) }, h, PW)).ok).toBe(false);
  });

  it('flags hashes with fewer iterations than configured', async () => {
    const h = await hashPassword(env, PW);
    const res = await verifyPassword({ ...env, PASSWORD_ITERATIONS: '30000' }, h, PW);
    expect(res).toEqual({ ok: true, needsRehash: true });
  });

  it('enforces the password policy', () => {
    expect(passwordProblem('short', 'a@b.co')).toMatch(/at least 12/);
    expect(passwordProblem('password1234', 'a@b.co')).toMatch(/too easy/);
    expect(passwordProblem('aaaaaaaaaaaaaaa', 'a@b.co')).toMatch(/too easy/);
    expect(passwordProblem('my-pat.lee-secret1', 'pat.lee@example.com')).toMatch(/email/);
    expect(passwordProblem(PW, 'pat@example.com')).toBeNull();
  });
});

describe('password sign-in', () => {
  it('creates an account from an invite with a password, signs in and audits', async () => {
    const { client, res } = await signUpWithPassword('pw1@example.com');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const me = await client.json<{ user: { email: string; isSuperadmin: boolean } }>(
      'GET',
      '/api/v1/auth/me',
    );
    expect(me.body.user).toMatchObject({ email: 'pw1@example.com', isSuperadmin: true });
    expect(
      await count(
        "SELECT COUNT(*) n FROM passkeys p JOIN users u ON u.id = p.user_id WHERE u.email = 'pw1@example.com'",
      ),
    ).toBe(0);
    expect(
      await count(
        "SELECT COUNT(*) n FROM users WHERE email = 'pw1@example.com' AND password_hash LIKE 'pbkdf2-sha256$%'",
      ),
    ).toBe(1);
    expect(
      await count("SELECT COUNT(*) n FROM audit_log WHERE action = 'auth.invite_accepted'"),
    ).toBeGreaterThan(0);
  });

  it('signs in with the right password and sets a session cookie', async () => {
    await signUpWithPassword('pw2@example.com');
    const client = newClient();
    const ok = await signIn(client, 'PW2@Example.com', PW);
    expect(ok.status).toBe(200);
    expect((await client.json('GET', '/api/v1/auth/me')).status).toBe(200);
    expect(
      await count("SELECT COUNT(*) n FROM audit_log WHERE action = 'auth.login' AND meta LIKE '%password%'"),
    ).toBeGreaterThan(0);
  });

  it('gives one generic error for wrong password, unknown email and disabled account', async () => {
    await signUpWithPassword('pw3@example.com');
    await env.DB.prepare("UPDATE users SET status = 'disabled' WHERE email = 'pw3@example.com'").run();
    await signUpWithPassword('pw4@example.com');
    const msgs = [
      (await signIn(newClient(), 'pw4@example.com', 'wrong password here')).body.error,
      (await signIn(newClient(), 'nobody@example.com', PW)).body.error,
      (await signIn(newClient(), 'pw3@example.com', PW)).body.error,
    ];
    expect(new Set(msgs).size).toBe(1);
    expect(msgs[0]).toBe('Email or password is incorrect');
    expect((await signIn(newClient(), 'pw4@example.com', 'wrong password here')).status).toBe(401);
  });

  it('locks an account after repeated failures, even from other IPs, and the right password is then refused', async () => {
    await signUpWithPassword('pw5@example.com');
    let last = 0;
    for (let i = 0; i < 12; i++)
      last = (await signIn(newClient(), 'pw5@example.com', `wrong password ${i}!`)).status;
    expect(last).toBe(429);
    const blocked = await signIn(newClient(), 'pw5@example.com', PW);
    expect(blocked.status).toBe(429);
  });

  it('rejects weak passwords on an invite and keeps the invite usable', async () => {
    const { res, token } = await signUpWithPassword('pw6@example.com', 'short');
    expect(res.status).toBe(422);
    const again = await newClient().json('POST', '/api/v1/auth/invite/password', { token, password: PW });
    expect(again.status).toBe(200);
  });

  it('an invite is single use', async () => {
    const { token } = await signUpWithPassword('pw7@example.com');
    const again = await newClient().json('POST', '/api/v1/auth/invite/password', { token, password: PW });
    expect(again.status).toBe(410);
  });

  it('a recovery invite resets the password of an existing account and signs out old sessions', async () => {
    const first = await signUpWithPassword('pw8@example.com');
    const { token } = await createInvite(env.DB, { email: 'pw8@example.com', isSuperadmin: true });
    const fresh = newClient();
    const res = await fresh.json('POST', '/api/v1/auth/invite/password', {
      token,
      password: 'a brand new passphrase',
    });
    expect(res.status).toBe(200);
    expect((await first.client.json('GET', '/api/v1/auth/me')).status).toBe(401);
    expect((await signIn(newClient(), 'pw8@example.com', PW)).status).toBe(401);
    expect((await signIn(newClient(), 'pw8@example.com', 'a brand new passphrase')).status).toBe(200);
  });
});

describe('changing the password', () => {
  it('needs the current password, signs out other sessions and keeps this one', async () => {
    const a = await signUpWithPassword('pw9@example.com');
    const other = newClient();
    expect((await signIn(other, 'pw9@example.com', PW)).status).toBe(200);

    const wrong = await a.client.json('PUT', '/api/v1/auth/password', {
      currentPassword: 'nope nope nope',
      newPassword: 'another good passphrase',
    });
    expect(wrong.status).toBe(403);
    const missing = await a.client.json('PUT', '/api/v1/auth/password', {
      newPassword: 'another good passphrase',
    });
    expect(missing.status).toBe(403);
    const weak = await a.client.json('PUT', '/api/v1/auth/password', {
      currentPassword: PW,
      newPassword: 'weak',
    });
    expect(weak.status).toBe(422);

    const ok = await a.client.json('PUT', '/api/v1/auth/password', {
      currentPassword: PW,
      newPassword: 'another good passphrase',
    });
    expect(ok.status).toBe(200);
    expect((await a.client.json('GET', '/api/v1/auth/me')).status).toBe(200);
    expect((await other.json('GET', '/api/v1/auth/me')).status).toBe(401);
    expect((await signIn(newClient(), 'pw9@example.com', PW)).status).toBe(401);
    expect((await signIn(newClient(), 'pw9@example.com', 'another good passphrase')).status).toBe(200);
    expect(
      await count("SELECT COUNT(*) n FROM audit_log WHERE action = 'auth.password_changed'"),
    ).toBeGreaterThan(0);
  });

  it('reports whether a password is set', async () => {
    const a = await signUpWithPassword('pw10@example.com');
    const r = await a.client.json<{ password: { set: boolean } }>('GET', '/api/v1/auth/passkeys');
    expect(r.body.password.set).toBe(true);
  });

  it('never stores or returns the password hash', async () => {
    const a = await signUpWithPassword('pw11@example.com');
    for (const path of ['/api/v1/auth/me', '/api/v1/auth/passkeys']) {
      expect(JSON.stringify((await a.client.json('GET', path)).body)).not.toContain('pbkdf2');
    }
  });
});
