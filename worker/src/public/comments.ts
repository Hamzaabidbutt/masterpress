/**
 * POST /_mp/comment: the public comment form (plain HTML, no JS). Everything is stored as text and
 * escaped on output. A comment waits for approval unless the site's settings say otherwise; the email is
 * kept only as a keyed hash. Spam controls: same-origin check, honeypot, per-visitor limit, link count,
 * duplicate check (plus the zone's WAF rate limit on this path, see `pnpm waf`).
 */
import { COMMENT_LIMITS, commentsOpen, parseDiscussion } from '@masterpress/shared/schemas';
import { ipHash, sha256Hex } from '../auth/crypto';
import { hit } from '../auth/throttle';
import { batchWithBump } from '../core/publish-versions';
import type { SiteConfig } from '../core/site';
import { commentsDal } from '../db/dal/comments';
import type { Env } from '../env';
import { clock } from '../lib/time';
import { securityHeaders } from './http';
import { dropStored } from './invalidate';
import { contentHandles } from './render';

const MAX_BODY = 32 * 1024;
const RULE = { limit: 5, windowSec: 600 };
/** More links than this is almost always spam. */
const SPAM_LINKS = 3;

function message(env: Env, status: number, text: string): Response {
  const h = new Headers({ 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  securityHeaders(h, env);
  return new Response(`${text}\nUse your browser’s Back button to return to the page.\n`, {
    status,
    headers: h,
  });
}

const clean = (v: unknown, max: number, lines = false) => {
  if (typeof v !== 'string') return '';
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
  const s = v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ');
  return (lines ? s : s.replace(/\s+/g, ' ')).trim().slice(0, max);
};

export async function handleComment(request: Request, env: Env, site: SiteConfig): Promise<Response> {
  const url = new URL(request.url);
  const origin = request.headers.get('origin');
  if (origin && origin !== 'null' && new URL(origin).host !== url.host)
    return message(env, 403, 'This form can only be sent from the site itself.');
  if (!/^application\/x-www-form-urlencoded\b/i.test(request.headers.get('content-type') ?? ''))
    return message(env, 415, 'Unsupported form.');
  const buf = await request.arrayBuffer();
  if (buf.byteLength > MAX_BODY) return message(env, 413, 'That comment is too long.');
  const f = new URLSearchParams(new TextDecoder().decode(buf));

  const postId = Number(f.get('post'));
  const name = clean(f.get('name'), COMMENT_LIMITS.name);
  const email = clean(f.get('email'), COMMENT_LIMITS.email).toLowerCase();
  const body = clean(f.get('body'), COMMENT_LIMITS.body, true);
  if (!Number.isSafeInteger(postId) || postId <= 0) return message(env, 400, 'Unknown page.');
  if (!name || !body || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    return message(env, 422, 'Please fill in your name, a valid email address and a comment.');

  const { db, control, shared } = contentHandles(env, site.shard);
  const dal = commentsDal(db, site.id);
  const { post, discussion: raw } = await dal.target(postId);
  const now = clock.now();
  const discussion = parseDiscussion(raw);
  if (!post || !commentsOpen(discussion, post, now)) return message(env, 403, 'Comments are closed here.');
  const back = (fragment: string) => {
    const h = new Headers({
      location: `${post.path.split('/').map(encodeURIComponent).join('/')}#${fragment}`,
      'cache-control': 'no-store',
    });
    return new Response(null, { status: 303, headers: h });
  };
  if (f.get('website')) return back('comment-received'); // a bot filled the hidden field

  const ip = await ipHash(env.SESSION_SECRET, request.headers.get('cf-connecting-ip'));
  if ((await hit(control, `comment:${site.id}:${ip ?? 'unknown'}`, RULE)) > 0)
    return message(env, 429, 'You are commenting too fast. Please wait a few minutes.');

  const links = body.match(/https?:\/\/|www\./gi)?.length ?? 0;
  const status =
    links > SPAM_LINKS
      ? 'spam'
      : discussion.moderation === 'none' || (discussion.moderation === 'links' && links === 0)
        ? 'approved'
        : 'pending';
  if (await dal.isDuplicate(postId, body, now - 86400)) return back('comment-received');
  const insert = dal.insert({
    postId,
    parentId: null,
    name,
    emailHash: (await sha256Hex(`${env.SESSION_SECRET}:comment:${email}`)).slice(0, 32),
    url: null,
    userId: null,
    body,
    status,
    ipHash: ip,
    now,
  });
  if (status !== 'approved') {
    await insert.run();
    return back('comment-received');
  }
  const { results } = await batchWithBump(control, db, site.id, [insert], {}, now, shared);
  await dropStored(env, site.id, [post.path, '/']);
  return back(`comment-${(results[0]?.results[0] as { id: number } | undefined)?.id ?? 'received'}`);
}
