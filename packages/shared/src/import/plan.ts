/**
 * What a WordPress export becomes in masterPress, decided up front and without I/O: which terms, posts,
 * attachments and menus are imported (parents before children), their statuses, SEO fields from
 * Yoast / Rank Math meta, and how the old site's URLs are rewritten. The admin importer runs this
 * plan against the API in small batches; tests run it against real exports.
 */
import type { ImportImage } from './html';
import { unsizedUrl, type WxrData, type WxrItem, type WxrTerm } from './wxr';

/** WordPress status → masterPress status (others — inherit, auto-draft, trash — are not imported). */
export const STATUS_MAP: Readonly<
  Record<string, 'published' | 'draft' | 'pending' | 'private' | 'scheduled'>
> = {
  publish: 'published',
  draft: 'draft',
  pending: 'pending',
  private: 'private',
  future: 'scheduled',
};

export interface PlanOptions {
  /** Post types that exist on the target site. */
  postTypes: readonly string[];
  /** Taxonomies that exist on the target site. */
  taxonomies: readonly string[];
  includeDrafts: boolean;
}

export interface PlannedTerm extends WxrTerm {
  /** Target taxonomy name (WordPress names are kept: category, post_tag, custom ones). */
  target: string;
}

export interface MenuPlanItem {
  wpId: number;
  parentWpId: number;
  label: string;
  kind: 'post' | 'term' | 'custom';
  /** post: the WordPress post id; term: "taxonomy/slug"; custom: the URL. */
  ref: string;
  target: '_blank' | null;
  order: number;
}
export interface MenuPlan {
  slug: string;
  name: string;
  items: MenuPlanItem[];
}

export interface ImportPlan {
  terms: PlannedTerm[];
  posts: WxrItem[];
  attachments: WxrItem[];
  menus: MenuPlan[];
  /** Counts of what is left out, by reason ("type:product", "status:trash", "taxonomy:post_format", …). */
  skipped: Record<string, number>;
  /** Attachment ids by parent post id (for [gallery] without ids). */
  attachmentsByParent: Map<number, number[]>;
}

const bump = (m: Record<string, number>, k: string, by = 1) => {
  m[k] = (m[k] ?? 0) + by;
};

export function planImport(data: WxrData, opts: PlanOptions): ImportPlan {
  const skipped: Record<string, number> = {};
  const taxonomies = new Set(opts.taxonomies);
  const types = new Set(opts.postTypes);

  // ── terms: known taxonomies only, parents before children ──
  const wanted = data.terms
    .map((t) => ({ ...t, target: t.taxonomy }))
    .filter((t) => {
      if (t.taxonomy === 'nav_menu') return false;
      if (!taxonomies.has(t.target)) {
        bump(skipped, `taxonomy:${t.taxonomy}`);
        return false;
      }
      return true;
    });
  const terms = parentsFirst(
    wanted,
    (t) => `${t.target}/${t.slug}`,
    (t) => (t.parent ? `${t.target}/${t.parent}` : null),
  );

  // ── posts ──
  const attachments: WxrItem[] = [];
  const attachmentsByParent = new Map<number, number[]>();
  const posts: WxrItem[] = [];
  const navItems: WxrItem[] = [];
  for (const it of data.items) {
    if (it.type === 'attachment') {
      if (!it.attachmentUrl) continue;
      attachments.push(it);
      if (it.parentWpId)
        attachmentsByParent.set(it.parentWpId, [...(attachmentsByParent.get(it.parentWpId) ?? []), it.wpId]);
      continue;
    }
    if (it.type === 'nav_menu_item') {
      navItems.push(it);
      continue;
    }
    if (!types.has(it.type)) {
      bump(skipped, `type:${it.type}`);
      continue;
    }
    const status = STATUS_MAP[it.status];
    if (!status || (!opts.includeDrafts && (status === 'draft' || status === 'pending'))) {
      bump(skipped, `status:${it.status}`);
      continue;
    }
    if (it.hasPassword) {
      bump(skipped, 'password-protected');
      continue;
    }
    posts.push(it);
  }
  for (const it of data.items) if (it.comments) bump(skipped, 'comments', it.comments);

  const byId = new Map(posts.map((p) => [p.wpId, p]));
  const ordered = parentsFirst(
    posts,
    (p) => String(p.wpId),
    (p) => (p.parentWpId && byId.has(p.parentWpId) ? String(p.parentWpId) : null),
  );

  return {
    terms,
    posts: ordered,
    attachments,
    menus: planMenus(data, navItems),
    skipped,
    attachmentsByParent,
  };
}

/** Topological order (parents first); cycles and missing parents fall back to roots. */
function parentsFirst<T>(list: T[], key: (t: T) => string, parent: (t: T) => string | null): T[] {
  const byKey = new Map(list.map((t) => [key(t), t]));
  const out: T[] = [];
  const state = new Map<string, 1 | 2>();
  const visit = (t: T) => {
    const k = key(t);
    if (state.get(k) === 2) return;
    if (state.get(k) === 1) return; // cycle
    state.set(k, 1);
    const p = parent(t);
    const pt = p ? byKey.get(p) : undefined;
    if (pt && pt !== t) visit(pt);
    state.set(k, 2);
    out.push(t);
  };
  for (const t of list) visit(t);
  return out;
}

/** Depth of each item in `posts` (0 = no imported parent); batches never mix a parent and its child. */
export function depthOf(posts: readonly WxrItem[]): Map<number, number> {
  const byId = new Map(posts.map((p) => [p.wpId, p]));
  const depth = new Map<number, number>();
  const get = (p: WxrItem, guard = 0): number => {
    const known = depth.get(p.wpId);
    if (known !== undefined) return known;
    const parent = p.parentWpId ? byId.get(p.parentWpId) : undefined;
    const d = parent && guard < 50 ? get(parent, guard + 1) + 1 : 0;
    depth.set(p.wpId, d);
    return d;
  };
  for (const p of posts) get(p);
  return depth;
}

function planMenus(data: WxrData, navItems: WxrItem[]): MenuPlan[] {
  const names = new Map(data.terms.filter((t) => t.taxonomy === 'nav_menu').map((t) => [t.slug, t.name]));
  const menus = new Map<string, MenuPlan>();
  for (const it of navItems) {
    const menuSlug = it.terms.find((t) => t.taxonomy === 'nav_menu')?.slug;
    if (!menuSlug) continue;
    const m = it.meta;
    const type = m._menu_item_type;
    const object = m._menu_item_object ?? '';
    const objectId = m._menu_item_object_id ?? '';
    let kind: MenuPlanItem['kind'];
    let ref: string;
    if (type === 'post_type') {
      kind = 'post';
      ref = objectId;
    } else if (type === 'taxonomy') {
      kind = 'term';
      // Terms are matched by slug on the new site; the item only knows the WordPress term id.
      const term = data.terms.find((t) => t.taxonomy === object && t.wpId > 0 && String(t.wpId) === objectId);
      ref = term ? `${object}/${term.slug}` : '';
    } else {
      kind = 'custom';
      ref = m._menu_item_url ?? '';
    }
    if (!ref) continue;
    const plan = menus.get(menuSlug) ?? { slug: menuSlug, name: names.get(menuSlug) || menuSlug, items: [] };
    plan.items.push({
      wpId: it.wpId,
      parentWpId: Number(m._menu_item_menu_item_parent) || 0,
      label: it.title,
      kind,
      ref,
      target: m._menu_item_target === '_blank' ? '_blank' : null,
      order: it.menuOrder,
    });
    menus.set(menuSlug, plan);
  }
  for (const p of menus.values()) p.items.sort((a, b) => a.order - b.order);
  return [...menus.values()];
}

// ── SEO plugins ──

export interface ImportedSeo {
  title?: string;
  description?: string;
  focusKeywords?: string[];
  canonical?: string;
  robots?: { index: boolean; follow: boolean };
}

/** Yoast "%%title%% %%sep%% %%sitename%%" and Rank Math "%title% %sep% %sitename%" → our template. */
export function seoTemplate(s: string): string {
  const vars: Record<string, string> = {
    title: '%title%',
    sitename: '%sitename%',
    sep: '%sep%',
    page: '%page%',
    sitedesc: '%tagline%',
    tagline: '%tagline%',
  };
  return s
    .replace(/%%?([a-z_]+)%%?/gi, (_, k: string) => vars[k.toLowerCase()] ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function seoFromMeta(meta: Record<string, string>): ImportedSeo | null {
  const out: ImportedSeo = {};
  const title = meta._yoast_wpseo_title || meta.rank_math_title || meta._aioseo_title || '';
  const desc = meta._yoast_wpseo_metadesc || meta.rank_math_description || meta._aioseo_description || '';
  const kw = meta._yoast_wpseo_focuskw || meta.rank_math_focus_keyword || '';
  const canonical = meta._yoast_wpseo_canonical || meta.rank_math_canonical_url || '';
  if (title.trim()) out.title = seoTemplate(title).slice(0, 300);
  if (desc.trim()) out.description = seoTemplate(desc).slice(0, 500);
  if (kw.trim())
    out.focusKeywords = kw
      .split(',')
      .map((k) => k.trim().slice(0, 100))
      .filter(Boolean)
      .slice(0, 5);
  if (/^https?:\/\/\S+$/.test(canonical.trim())) out.canonical = canonical.trim().slice(0, 2048);
  const noindex =
    meta['_yoast_wpseo_meta-robots-noindex'] === '1' || /(^|,|")noindex/.test(meta.rank_math_robots ?? '');
  const nofollow =
    meta['_yoast_wpseo_meta-robots-nofollow'] === '1' || /(^|,|")nofollow/.test(meta.rank_math_robots ?? '');
  if (noindex || nofollow) out.robots = { index: !noindex, follow: !nofollow };
  return Object.keys(out).length ? out : null;
}

// ── URLs ──

/** Host (+ path for sites in a subdirectory) that identifies the source site in import keys. */
export function sourceKey(baseUrl: string): string {
  try {
    const u = new URL(baseUrl);
    return `${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return baseUrl.toLowerCase();
  }
}

/** The old URL's path, as the new site's router sees it (decoded, no trailing slash); null if off-site. */
export function oldPath(url: string, baseUrl: string): string | null {
  let u: URL;
  let base: URL;
  try {
    u = new URL(url, baseUrl);
    base = new URL(baseUrl);
  } catch {
    return null;
  }
  const bare = (h: string) => h.toLowerCase().replace(/^www\./, '');
  if (bare(u.host) !== bare(base.host)) return null;
  let p: string;
  try {
    p = decodeURIComponent(u.pathname);
  } catch {
    return null;
  }
  const segs = p.split('/').filter(Boolean);
  if (segs.some((s) => s === '.' || s === '..')) return null;
  return `/${segs.join('/')}`;
}

/**
 * Link rewriting for imported content: links into the old site become root-relative (the import's
 * redirects take them to the new URLs); links to uploaded files go to the imported media.
 */
export function linkRewriter(
  baseUrl: string,
  media: (url: string) => ImportImage | null,
): (href: string) => string {
  return (href) => {
    const m = media(href);
    if (m) return m.src;
    if (!/^(https?:)?\/\//i.test(href)) return href;
    const path = oldPath(href, baseUrl);
    if (path === null) return href;
    const u = new URL(href, baseUrl);
    return `${path}${u.search}${u.hash}`;
  };
}

/** Image lookup by old URL: exact, then the unsized original ("-300x200"), ignoring scheme and query. */
export function mediaLookup(map: ReadonlyMap<string, ImportImage>): (url: string) => ImportImage | null {
  const norm = (u: string) => u.replace(/^https?:/i, '').replace(/[?#].*$/, '');
  const idx = new Map<string, ImportImage>();
  for (const [k, v] of map) idx.set(norm(k), v);
  return (url) => {
    const n = norm(url.startsWith('//') || /^https?:/i.test(url) ? url : '');
    if (!n) return null;
    return idx.get(n) ?? idx.get(norm(unsizedUrl(n))) ?? null;
  };
}
