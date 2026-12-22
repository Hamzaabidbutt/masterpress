/** Comments under a post: the approved ones (staff replies nested one level) and a plain HTML form. */
import { html, type Raw } from './html';
import { formatDate, type RenderState } from './parts';
import type { CommentView, SinglePost } from './types';

function comment(c: CommentView, s: RenderState): Raw {
  const name = c.url
    ? html`<a href="${c.url}" rel="nofollow ugc noopener">${c.author}</a>`
    : html`${c.author}`;
  return html`<li id="comment-${c.id}" class="comment"><p class="comment-meta"><strong>${name}</strong>${
    c.staff && html` <span class="badge">Author</span>`
  } · ${formatDate(c.createdAt, s)}</p>${c.text
    .split(/\n{2,}/)
    .map(
      (p) => html`<p>${p.split('\n').map((l, i) => (i ? html`<br>${l}` : html`${l}`))}</p>`,
    )}${c.replies.length > 0 && html`<ol class="comments-list">${c.replies.map((r) => comment(r, s))}</ol>`}</li>`;
}

export function comments(c: NonNullable<SinglePost['comments']>, postId: number, s: RenderState): Raw {
  return html`<section class="comments" id="comments" aria-labelledby="comments-h"><h2 id="comments-h">${
    c.total ? `Comments (${c.total})` : 'Comments'
  }</h2>${c.list.length > 0 && html`<ol class="comments-list">${c.list.map((x) => comment(x, s))}</ol>`}${
    c.open
      ? html`<p class="comment-note" id="comment-received" role="status">Thank you. Your comment was received and will show once it is approved.</p><form class="comment-form" method="post" action="/_mp/comment"><input type="hidden" name="post" value="${postId}"><p><label for="c-body">Comment</label><textarea id="c-body" name="body" rows="5" required maxlength="5000"></textarea></p><div class="comment-fields"><p><label for="c-name">Name</label><input id="c-name" name="name" required maxlength="80" autocomplete="name"></p><p><label for="c-email">Email (not shown)</label><input id="c-email" name="email" type="email" required maxlength="254" autocomplete="email"></p></div><p class="hp" aria-hidden="true"><label for="c-site">Leave this empty</label><input id="c-site" name="website" tabindex="-1" autocomplete="off"></p><button class="btn" type="submit">Post comment</button></form>`
      : html`<p class="comments-closed">Comments are closed.</p>`
  }</section>`;
}
