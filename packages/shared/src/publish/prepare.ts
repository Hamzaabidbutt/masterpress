/**
 * The CPU-bound part of the post save/publish path, kept pure (no I/O) so it can be benchmarked
 * outside workerd (where timers don't advance during pure CPU work) and reused by the Worker.
 */

import { type WalkOptions, type WalkResult, walkContent } from '../blocks/walker';
import { PostSave } from '../schemas';
import { slugify } from '../util/html';

export interface PreparedSave {
  input: PostSave;
  slug: string;
  /** Canonical JSON for storage (normalized key order is not required; we store what we validated). */
  contentJson: string;
  walk: WalkResult;
  excerpt: string;
}

export function prepareSave(bodyText: string, opts: WalkOptions = {}): PreparedSave {
  const raw: unknown = JSON.parse(bodyText);
  const input = PostSave.parse(raw);
  const walk = walkContent(input.content, opts);
  const slug = input.slug ?? (slugify(input.title) || 'untitled');
  const excerpt = input.excerpt?.trim() || autoExcerpt(walk.text, 160);
  return { input, slug, contentJson: JSON.stringify(input.content), walk, excerpt };
}

export function autoExcerpt(text: string, max: number): string {
  const firstPara = text.slice(0, max * 2).split('\n', 1)[0] ?? '';
  if (firstPara.length <= max) return firstPara;
  const cut = firstPara.lastIndexOf(' ', max - 1);
  return `${firstPara.slice(0, cut > 40 ? cut : max - 1)}…`;
}
