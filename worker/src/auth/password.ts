/**
 * Password hashing on the Workers free plan (10 ms CPU per request).
 *
 * Hash = PBKDF2-SHA256(HMAC-SHA256(pepper, password), salt, iterations). Workers cap PBKDF2 at 100,000
 * iterations, and 100,000 costs ~13 ms of CPU, more than the whole free-plan budget. So:
 *  - the default is 20,000 iterations (~4 ms);
 *  - the password is first keyed with a server-side pepper (a Worker secret, never in D1), so a leaked
 *    database alone cannot be attacked offline however few iterations it uses;
 *  - the iteration count is stored in each hash and raised transparently at the next sign-in once
 *    PASSWORD_ITERATIONS is increased (paid plans can use 100,000);
 *  - sign-in is throttled per IP and per account (api/auth.ts).
 */
import type { Env } from '../env';
import { b64url, fromB64url, hmac } from './crypto';

const enc = new TextEncoder();
const PREFIX = 'pbkdf2-sha256';
export const DEFAULT_ITERATIONS = 20_000;
export const MAX_ITERATIONS = 100_000;
export const MIN_LENGTH = 12;
export const MAX_LENGTH = 200;

export function iterationsFor(env: Pick<Env, 'PASSWORD_ITERATIONS'>): number {
  const n = Number(env.PASSWORD_ITERATIONS);
  return Number.isInteger(n) && n >= 1000 ? Math.min(n, MAX_ITERATIONS) : DEFAULT_ITERATIONS;
}

const pepperOf = (env: Pick<Env, 'PASSWORD_PEPPER' | 'SESSION_SECRET'>) =>
  env.PASSWORD_PEPPER ?? env.SESSION_SECRET;

async function derive(
  env: Pick<Env, 'PASSWORD_PEPPER' | 'SESSION_SECRET'>,
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
) {
  const keyed = await hmac(pepperOf(env), `pw:${password.normalize('NFKC')}`);
  const key = await crypto.subtle.importKey('raw', enc.encode(keyed), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256),
  );
}

export async function hashPassword(env: Env, password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iterations = iterationsFor(env);
  const hash = await derive(env, password, salt, iterations);
  return `${PREFIX}$${iterations}$${b64url(salt)}$${b64url(hash)}`;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}

/** `needsRehash` is true when the stored hash uses fewer iterations than the current setting. */
export async function verifyPassword(
  env: Env,
  stored: string | null,
  password: string,
): Promise<{ ok: boolean; needsRehash: boolean }> {
  const parts = stored?.split('$');
  if (!stored || parts?.length !== 4 || parts[0] !== PREFIX) {
    // Unknown account or no password: spend the same CPU so timing doesn't reveal which emails exist.
    await derive(env, password, new Uint8Array(16), iterationsFor(env));
    return { ok: false, needsRehash: false };
  }
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1000 || iterations > MAX_ITERATIONS)
    return { ok: false, needsRehash: false };
  let salt: Uint8Array<ArrayBuffer>;
  let want: Uint8Array;
  try {
    salt = fromB64url(parts[2]!);
    want = fromB64url(parts[3]!);
  } catch {
    return { ok: false, needsRehash: false };
  }
  const got = await derive(env, password, salt, iterations);
  const ok = equal(got, want);
  return { ok, needsRehash: ok && iterations < iterationsFor(env) };
}

const COMMON = new Set(
  [
    'password1234',
    'password12345',
    '123456789012',
    'qwertyuiop12',
    'letmein12345',
    'administrator',
    'iloveyou1234',
    'masterpress1',
    'welcome12345',
  ].map((s) => s.toLowerCase()),
);

/** Returns a user-facing problem, or null when the password is acceptable. */
export function passwordProblem(password: string, email: string): string | null {
  if (password.length < MIN_LENGTH)
    return `Use at least ${MIN_LENGTH} characters (a few random words work well).`;
  if (password.length > MAX_LENGTH) return `Use at most ${MAX_LENGTH} characters.`;
  const lower = password.toLowerCase();
  if (COMMON.has(lower) || /^(.)\1+$/.test(password)) return 'That password is too easy to guess.';
  const local = email.split('@')[0]?.toLowerCase() ?? '';
  if (lower === email.toLowerCase() || (local.length >= 4 && lower.includes(local)))
    return 'The password must not contain your email address.';
  return null;
}
