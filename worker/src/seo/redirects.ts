/**
 * Redirect rules: validation (admin API) and matching (render path). Matching order is exact →
 * longest prefix → regex in id order; redirects only apply where nothing is published (a live post
 * or term always wins), so a stale rule can never hide content.
 */
import { canonicalPath } from '../public/http';

export const REDIRECT_STATUSES = [301, 302, 307, 308, 410] as const;
export type RedirectStatus = (typeof REDIRECT_STATUSES)[number];
export const MAX_REGEX_RULES = 200;
export const MAX_REDIRECTS = 20_000;

export interface RedirectRule {
  id: number;
  source: string;
  target: string | null;
  status: number;
}

export type RedirectHit = { id: number; status: RedirectStatus; location: string | null } | null;

/**
 * Regexes run against every unmatched URL, so patterns that can backtrack catastrophically are refused:
 * a quantified group that itself contains a quantifier (`(a+)+`, `(\w*)*`, `(a|aa){2,}`), backreferences
 * and lookbehind. Paths are at most 1,024 characters.
 */
export function regexProblem(src: string): string | null {
  if (src.length > 300) return 'Pattern is too long (300 characters at most)';
  try {
    new RegExp(src, 'u');
  } catch (e) {
    return `Invalid pattern: ${(e as Error).message}`;
  }
  if (/\\[1-9]|\\k</.test(src)) return 'Backreferences are not allowed';
  if (/\(\?<[=!]/.test(src)) return 'Lookbehind is not allowed';
  if ((src.match(/(?<!\\)\.[*+]/g) ?? []).length > 2) return 'Use at most two .* or .+ in a pattern';
  // Walk groups: a group with an inner quantifier or alternation, followed by a quantifier.
  const stack: Array<{ quantified: boolean; alt: boolean }> = [];
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '[') {
      // skip character class
      i++;
      while (i < src.length && src[i] !== ']') {
        if (src[i] === '\\') i++;
        i++;
      }
      continue;
    }
    if (ch === '(') stack.push({ quantified: false, alt: false });
    else if (ch === '|' && stack.length) stack[stack.length - 1]!.alt = true;
    else if (ch === ')') {
      const g = stack.pop();
      const next = src[i + 1];
      const quantifiedGroup = next === '*' || next === '+' || next === '{' || next === '?';
      const repeats = next === '*' || next === '+' || next === '{';
      if (g && repeats && (g.quantified || g.alt)) return 'Nested quantifiers can make the pattern too slow';
      if (stack.length && (g?.quantified || quantifiedGroup)) stack[stack.length - 1]!.quantified = true;
    } else if ((ch === '*' || ch === '+' || ch === '{') && stack.length)
      stack[stack.length - 1]!.quantified = true;
  }
  return null;
}

/** Target: a site path or an absolute http(s) URL. Returns the normalized target or an error. */
export function normalizeTarget(t: string): { ok: string } | { error: string } {
  const v = t.trim();
  if (v.startsWith('/') && !v.startsWith('//')) {
    const q = v.indexOf('?');
    const h = v.indexOf('#');
    const cut = Math.min(q < 0 ? v.length : q, h < 0 ? v.length : h);
    const p = canonicalPath(v.slice(0, cut));
    if (!p) return { error: 'Target path is not valid' };
    return { ok: p + v.slice(cut) };
  }
  try {
    const u = new URL(v);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return { error: 'Target must be http(s)' };
    if (u.username || u.password) return { error: 'Target must not contain credentials' };
    return { ok: u.toString() };
  } catch {
    return { error: 'Target must be a path like /new-page or a full URL' };
  }
}

const compiled = new Map<string, RegExp>();
function re(src: string): RegExp | null {
  let r = compiled.get(src);
  if (r) return r;
  try {
    r = new RegExp(src, 'u');
  } catch {
    return null;
  }
  if (compiled.size > 2000) compiled.clear();
  compiled.set(src, r);
  return r;
}

/** `$1`…`$9` in a regex rule's target take the captured groups (encoded as path text). */
function substitute(target: string, m: RegExpExecArray): string {
  return target.replace(/\$([1-9])/g, (_, n: string) => m[Number(n)] ?? '');
}

export function matchRedirect(
  path: string,
  exact: RedirectRule | null | undefined,
  prefix: RedirectRule | null | undefined,
  regex: readonly RedirectRule[],
): RedirectHit {
  const hit = (r: RedirectRule, location: string | null): RedirectHit => {
    const status = (REDIRECT_STATUSES as readonly number[]).includes(r.status)
      ? (r.status as RedirectStatus)
      : 301;
    if (status === 410 || location === null) return { id: r.id, status: 410, location: null };
    return { id: r.id, status, location };
  };
  if (exact) return hit(exact, exact.target);
  if (prefix)
    return hit(prefix, prefix.target === null ? null : prefix.target + path.slice(prefix.source.length));
  for (const r of regex) {
    const rx = re(r.source);
    const m = rx?.exec(path);
    if (m) return hit(r, r.target === null ? null : substitute(r.target, m));
  }
  return null;
}
