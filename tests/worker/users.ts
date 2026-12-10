import { env, exports } from 'cloudflare:workers';
import { expect } from 'vitest';
import { createInvite, type InviteSpec } from '../../worker/src/auth/invites';
import { AdminClient, SoftAuthenticator } from './authenticator';

export const newClient = () => new AdminClient(exports.default);
export const newAuth = () => new SoftAuthenticator('admin.test', 'https://admin.test');

/** Accepts an invite with a fresh software passkey; returns a signed-in client. */
export async function signUp(spec: InviteSpec) {
  const { token } = await createInvite(env.DB, spec);
  const client = newClient();
  const auth = newAuth();
  const opts = await client.json<{ options: { challenge: string; user: { id: string } } }>(
    'POST',
    '/api/v1/auth/invite/options',
    { token },
  );
  expect(opts.status).toBe(200);
  const res = await client.json('POST', '/api/v1/auth/invite/verify', {
    token,
    response: await auth.register(opts.body.options),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const me = await client.json<{ user: { id: number } }>('GET', '/api/v1/auth/me');
  return { client, auth, userId: me.body.user.id };
}
