/**
 * Display conditions for headers, footers, sidebars and hooks. A page is described by "facts"
 * (the rules that are true for it); a part matches when one include rule is a fact and no exclude
 * rule is. Among matching parts the most specific include wins, then the lowest priority number.
 */
import type { Conditions } from './schema';
import type { PageContext, Part } from './types';

export function pageFacts(ctx: PageContext): Set<string> {
  const f = new Set<string>();
  switch (ctx.kind) {
    case 'single': {
      const p = ctx.post;
      f.add('singular');
      f.add(`single:${p.type}`);
      f.add(`post:${p.id}`);
      for (const t of p.terms) f.add(`in-term:${t.id}`);
      if (ctx.isFront) f.add('front');
      break;
    }
    case 'home':
      f.add('home');
      if (ctx.isFront) f.add('front');
      break;
    case 'archive':
      f.add('archive');
      if (ctx.archive.by === 'author') f.add('author');
      if (ctx.archive.type) f.add(`archive:${ctx.archive.type}`);
      if (ctx.archive.termId) f.add(`term:${ctx.archive.termId}`);
      break;
    case 'search':
      f.add('search');
      break;
    case '404':
      f.add('404');
      break;
  }
  return f;
}

export function ruleSpecificity(rule: string): number {
  if (rule.startsWith('post:')) return 100;
  if (rule.startsWith('term:') || rule.startsWith('in-term:')) return 50;
  if (rule === 'singular' || rule === 'archive') return 10;
  return 20; // single:<t>, archive:<t>, front, home, search, 404, author
}

/** Specificity of the best matching include rule; -1 when the conditions don't match. */
export function matchScore(c: Conditions, facts: Set<string>): number {
  if ('all' in c) return 1;
  for (const r of c.exclude ?? []) if (facts.has(r)) return -1;
  let best = -1;
  for (const r of c.include) if (facts.has(r)) best = Math.max(best, ruleSpecificity(r));
  return best;
}

export function pickPart<T>(parts: readonly Part<T>[], facts: Set<string>): Part<T> | null {
  let best: Part<T> | null = null;
  let bestScore = -1;
  for (const p of parts) {
    const s = matchScore(p.conditions, facts);
    if (s < 0) continue;
    if (s > bestScore || (s === bestScore && best && p.priority < best.priority)) {
      best = p;
      bestScore = s;
    }
  }
  return best;
}

/** All matching parts in priority order (hooks: every match renders). */
export function matchingParts<T>(parts: readonly Part<T>[], facts: Set<string>): Part<T>[] {
  return parts
    .filter((p) => matchScore(p.conditions, facts) >= 0)
    .sort((a, b) => a.priority - b.priority || a.id - b.id);
}

export function anyFact(rules: readonly string[], facts: Set<string>): boolean {
  for (const r of rules) if (facts.has(r)) return true;
  return false;
}
