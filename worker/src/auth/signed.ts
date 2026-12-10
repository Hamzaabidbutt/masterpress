/**
 * Signed, expiring, purpose-bound tokens (used for the WebAuthn challenge cookie).
 * No D1 write per login attempt: state rides in an HttpOnly cookie, bound to its purpose.
 */
import { clock } from '../lib/time';
import { b64url, fromB64url, hmac, hmacVerify } from './crypto';

const enc = new TextEncoder();
const dec = new TextDecoder();

export async function signPayload(
  secret: string,
  purpose: string,
  data: Record<string, unknown>,
  ttlSec: number,
) {
  const body = b64url(enc.encode(JSON.stringify({ ...data, p: purpose, exp: clock.now() + ttlSec })));
  return `${body}.${await hmac(secret, `${purpose}.${body}`)}`;
}

export async function verifyPayload<T extends Record<string, unknown>>(
  secret: string,
  purpose: string,
  token: string | undefined | null,
): Promise<T | null> {
  if (!token || token.length > 4096) return null;
  const dot = token.indexOf('.');
  if (dot < 1) return null;
  const body = token.slice(0, dot);
  if (!(await hmacVerify(secret, `${purpose}.${body}`, token.slice(dot + 1)))) return null;
  try {
    const data = JSON.parse(dec.decode(fromB64url(body))) as T & { p: string; exp: number };
    if (data.p !== purpose || typeof data.exp !== 'number' || data.exp < clock.now()) return null;
    return data;
  } catch {
    return null;
  }
}
