/**
 * Role → capability map, shared by the Worker (enforcement) and the admin UI (hiding controls).
 * WordPress model: superadmin › admin › editor › author › contributor.
 * The UI check is cosmetic; every API route enforces with the same table.
 */
import type { Role } from '../schemas';

export const CAPABILITIES = [
  // content
  'posts.read', //          list/read all posts in the admin (incl. others' drafts)
  'posts.edit_own',
  'posts.edit_others',
  'posts.publish', //       publish/schedule own posts (+ others' if posts.edit_others)
  'posts.delete_own',
  'posts.delete_others',
  'pages.edit', //          pages and other hierarchical types
  'terms.manage',
  'terms.assign',
  'media.upload',
  'media.edit_others',
  'comments.moderate',
  // site
  'seo.manage', //          site-wide SEO, redirects, 404 monitor, sitemaps
  'seo.edit_post', //       per-post SEO fields on posts the user may edit
  'theme.manage', //        Atlas builder, menus, widgets, customizer
  'settings.manage',
  'users.manage', //        site memberships
  'import.run',
  'backups.manage',
  'usage.view',
  // global (superadmin only)
  'network.manage', //      sites, domains, all users
] as const;
export type Capability = (typeof CAPABILITIES)[number];

const contributor: Capability[] = ['posts.edit_own', 'posts.delete_own', 'terms.assign', 'seo.edit_post'];
const author: Capability[] = [...contributor, 'posts.publish', 'media.upload'];
const editor: Capability[] = [
  ...author,
  'posts.read',
  'posts.edit_others',
  'posts.delete_others',
  'pages.edit',
  'terms.manage',
  'media.edit_others',
  'comments.moderate',
  'seo.manage',
];
const admin: Capability[] = [
  ...editor,
  'theme.manage',
  'settings.manage',
  'users.manage',
  'import.run',
  'backups.manage',
  'usage.view',
];

export const ROLE_CAPS: Readonly<Record<Role, ReadonlySet<Capability>>> = {
  contributor: new Set(contributor),
  author: new Set(author),
  editor: new Set(editor),
  admin: new Set(admin),
};
const ALL: ReadonlySet<Capability> = new Set(CAPABILITIES);

export interface Actor {
  userId: number;
  isSuperadmin: boolean;
  /** Role on the current site; null when the user has no membership (superadmins act as admin+network). */
  role: Role | null;
}

export function capsOf(actor: Actor): ReadonlySet<Capability> {
  if (actor.isSuperadmin) return ALL;
  return actor.role ? ROLE_CAPS[actor.role] : new Set();
}

export function can(actor: Actor, cap: Capability): boolean {
  return capsOf(actor).has(cap);
}

export type PostAction = 'edit' | 'delete' | 'publish';

/**
 * Object-level check for a post. `post.status` matters: contributors can't edit a post once it's
 * published (WordPress behaviour), authors can.
 */
export function canOnPost(
  actor: Actor,
  action: PostAction,
  post: { authorId: number; status: string; type: string },
): boolean {
  const own = post.authorId === actor.userId;
  const caps = capsOf(actor);
  if (post.type === 'page' && !caps.has('pages.edit')) return false;
  switch (action) {
    case 'edit':
      if (!own) return caps.has('posts.edit_others');
      if (!caps.has('posts.edit_own')) return false;
      return caps.has('posts.publish') || !['published', 'scheduled', 'private'].includes(post.status);
    case 'delete':
      if (!own) return caps.has('posts.delete_others');
      if (!caps.has('posts.delete_own')) return false;
      return caps.has('posts.publish') || post.status !== 'published';
    case 'publish':
      return caps.has('posts.publish') && (own || caps.has('posts.edit_others'));
  }
}
