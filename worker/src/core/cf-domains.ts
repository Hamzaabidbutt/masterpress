/**
 * Connects a hostname to this Worker as a Workers Custom Domain (Cloudflare creates the DNS record and
 * the certificate). Optional: needs the secrets CF_API_TOKEN (Workers Scripts: Edit, Workers Routes:
 * Edit and Zone: Read) and CF_ACCOUNT_ID. Without them the admin shows the steps to do by hand.
 */
import type { Env } from '../env';

type CfEnv = Pick<Env, 'CF_API_TOKEN' | 'CF_ACCOUNT_ID' | 'WORKER_NAME'>;
export type Attach = { state: 'connected' } | { state: 'manual' } | { state: 'failed'; reason: string };

export const canAttach = (env: CfEnv): boolean => !!(env.CF_API_TOKEN && env.CF_ACCOUNT_ID);
export const workerName = (env: CfEnv): string => env.WORKER_NAME || 'masterpress';

async function cf<T>(env: CfEnv, path: string, init: RequestInit = {}) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...init,
    headers: { authorization: `Bearer ${env.CF_API_TOKEN}`, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    result?: T;
    errors?: Array<{ code: number; message: string }>;
  };
  return {
    ok: res.ok && body.success !== false,
    status: res.status,
    result: body.result,
    errors: body.errors,
  };
}

/** The zone that owns a hostname: shop.example.co.uk is looked up as itself, then its parents. */
async function zoneOf(env: CfEnv, host: string): Promise<{ id: string } | { reason: string }> {
  const labels = host.split('.');
  for (let i = 0; i < labels.length - 1; i++) {
    const name = labels.slice(i).join('.');
    const r = await cf<Array<{ id: string; status: string }>>(
      env,
      `/zones?name=${encodeURIComponent(name)}&account.id=${encodeURIComponent(env.CF_ACCOUNT_ID!)}`,
    );
    if (!r.ok)
      return {
        reason:
          r.status === 403 || r.status === 401
            ? 'The Cloudflare token may not read zones (it needs Zone: Read)'
            : `Cloudflare answered ${r.status}`,
      };
    const zone = r.result?.[0];
    if (zone)
      return zone.status === 'active'
        ? { id: zone.id }
        : {
            reason: `${name} is in your Cloudflare account but not active yet: change its nameservers first`,
          };
  }
  return { reason: 'This domain is not in your Cloudflare account yet: add it there first' };
}

export async function attachDomain(env: CfEnv, host: string): Promise<Attach> {
  if (!canAttach(env)) return { state: 'manual' };
  try {
    const zone = await zoneOf(env, host);
    if ('reason' in zone) return { state: 'failed', reason: zone.reason };
    // No override_existing_origin: a hostname that already serves another Worker is never taken over.
    const r = await cf(env, `/accounts/${env.CF_ACCOUNT_ID}/workers/domains`, {
      method: 'PUT',
      body: JSON.stringify({
        hostname: host,
        service: workerName(env),
        zone_id: zone.id,
        environment: 'production',
      }),
    });
    if (r.ok) return { state: 'connected' };
    const e = r.errors?.[0];
    return {
      state: 'failed',
      reason:
        r.status === 403 || r.status === 401
          ? 'The Cloudflare token may not change Worker domains (it needs Workers Scripts: Edit and Workers Routes: Edit)'
          : (e?.message ?? `Cloudflare answered ${r.status}`),
    };
  } catch {
    return { state: 'failed', reason: 'Cloudflare did not answer; try again' };
  }
}

/** Releases a hostname, only when it points at this Worker. */
export async function detachDomain(env: CfEnv, host: string): Promise<Attach> {
  if (!canAttach(env)) return { state: 'manual' };
  try {
    const list = await cf<Array<{ id: string; hostname: string; service: string }>>(
      env,
      `/accounts/${env.CF_ACCOUNT_ID}/workers/domains?hostname=${encodeURIComponent(host)}`,
    );
    const d = list.result?.find((x) => x.hostname === host);
    if (!list.ok) return { state: 'failed', reason: `Cloudflare answered ${list.status}` };
    if (!d || d.service !== workerName(env)) return { state: 'connected' };
    const r = await cf(env, `/accounts/${env.CF_ACCOUNT_ID}/workers/domains/${d.id}`, { method: 'DELETE' });
    // The delete answers with an empty body.
    return r.status < 300
      ? { state: 'connected' }
      : { state: 'failed', reason: `Cloudflare answered ${r.status}` };
  } catch {
    return { state: 'failed', reason: 'Cloudflare did not answer; try again' };
  }
}
