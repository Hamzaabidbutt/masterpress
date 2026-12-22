/**
 * URL paths for posts and terms. Paths are stored canonical: leading slash, NO trailing slash
 * ("/hello-world", "/docs/install"). The site's trailing-slash policy is applied when URLs are
 * printed and when request paths are normalized, so changing the policy never rewrites rows.
 */
export const POST_STRUCTURES = [
  '/%postname%/',
  '/%year%/%monthnum%/%postname%/',
  '/%year%/%monthnum%/%day%/%postname%/',
  '/%category%/%postname%/',
  '/blog/%postname%/',
] as const;
export type PostStructure = (typeof POST_STRUCTURES)[number];

export interface PostPathInput {
  type: string;
  slug: string;
  /** Post types: the type's rewrite base ("" for post/page). */
  rewriteBase: string;
  hierarchical: boolean;
  /** For hierarchical types: the parent's stored path (e.g. "/docs"). */
  parentPath?: string | null;
  /** Site permalink structure (applies to type "post" only). */
  structure: string;
  publishedAt: number | null;
  timezone: string;
  /** Primary category slug path ("news/local") for %category%. */
  categoryPath?: string | null;
  /** Non-default language prefix ("fr"), or null. */
  localePrefix?: string | null;
}

function dateParts(ts: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
    .formatToParts(new Date(ts * 1000))
    .reduce<Record<string, string>>((acc, p) => {
      acc[p.type] = p.value;
      return acc;
    }, {});
  return { year: parts.year!, month: parts.month!, day: parts.day! };
}

export function buildPostPath(i: PostPathInput): string {
  let path: string;
  if (i.type === 'post') {
    const d = dateParts(i.publishedAt ?? Math.floor(Date.now() / 1000), i.timezone);
    path = i.structure
      .replace('%year%', d.year)
      .replace('%monthnum%', d.month)
      .replace('%day%', d.day)
      .replace('%category%', i.categoryPath || 'uncategorized')
      .replace('%postname%', i.slug);
  } else if (i.hierarchical && i.parentPath) {
    path = `${i.parentPath}/${i.slug}`;
  } else {
    path = i.rewriteBase ? `/${i.rewriteBase}/${i.slug}` : `/${i.slug}`;
  }
  path = normalizePath(path);
  if (!i.localePrefix) return path;
  const prefix = `/${i.localePrefix}`;
  // A page named after the language ("es") is that language's home, and its children are already below it.
  return path === prefix || path.startsWith(`${prefix}/`) ? path : `${prefix}${path}`;
}

/** "/a//b/" → "/a/b"; "" → "/". */
export function normalizePath(p: string): string {
  const s = `/${p.split('/').filter(Boolean).join('/')}`;
  return s;
}

export function termPath(rewriteBase: string, slugChain: string[]): string {
  return normalizePath(`${rewriteBase}/${slugChain.join('/')}`);
}

/** Paths a post may not take because the router owns them. */
export const RESERVED_PREFIXES = [
  '/admin',
  '/api',
  '/_mp',
  '/feed',
  '/search',
  '/sitemap',
  '/wp-content',
  '/.well-known',
];
export function isReservedPath(path: string): boolean {
  return (
    RESERVED_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`)) || /\.(xml|txt|json)$/.test(path)
  );
}
