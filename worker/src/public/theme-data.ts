/**
 * Theme data (settings, layouts, menus, logo) changes only when `render_generation` changes, so it is
 * loaded in ONE D1 batch and cached per isolate per (site, gen). Render misses after the first pay
 * nothing for it.
 */

import {
  codeActive,
  type Discussion,
  parseDiscussion,
  parseSiteCode,
  type SiteCode,
} from '@masterpress/shared/schemas';
import { parseSeoSettings, type SeoSettings } from '@masterpress/shared/seo';
import type { Img, MenuNode, Needs, Part, ThemeData } from '@masterpress/theme-atlas';
import { ATLAS_CSS } from '@masterpress/theme-atlas/css';
import {
  Conditions,
  type FooterData,
  type HeaderData,
  type HookData,
  type HookName,
  Identity,
  PART_KINDS,
  PartData,
  parseCustomizer,
  Reading,
  type SidebarData,
} from '@masterpress/theme-atlas/schema';
import { IsolateCache } from '../core/isolate-cache';
import type { D1Handle } from '../db/dal/model';
import type { MediaCols } from '../db/dal/public';
import { publicDal } from '../db/dal/public';
import { mediaBase } from '../lib/media-url';
import { shareImage } from '../seo/head';
import type { LdImage } from '../seo/jsonld';

export interface PostTypeInfo {
  name: string;
  label: string;
  hasArchive: boolean;
  public: boolean;
  base: string;
  hierarchical: boolean;
}

export interface SiteTheme {
  gen: number;
  theme: ThemeData;
  reading: Reading;
  types: PostTypeInfo[];
  taxonomies: Array<{
    name: string;
    label: string;
    public: boolean;
    hierarchical: boolean;
    objectTypes: string[];
  }>;
  /** Union of listings any part could need: loaded in the same batch as the page (one round trip). */
  maxNeeds: Needs;
  seo: SeoSettings;
  /** Fallback share image (SEO settings), and the logo as a JSON-LD image. */
  socialImage: LdImage | null;
  logoImage: LdImage | null;
  code: SiteCode;
  /** Printed on every page; null when the site runs no scripts of its own. */
  codeHtml: { head: string; body: string } | null;
  discussion: Discussion;
}

export const SETTINGS_KEYS = [
  'site.identity',
  'reading',
  'theme.atlas',
  'seo',
  'code',
  'discussion',
] as const;

interface Variant {
  w: number;
  h: number | null;
  fmt: string;
  key: string;
}

function mediaImage(m: MediaCols | undefined, base: string): LdImage | null {
  return m ? shareImage({ key: m.mKey, w: m.mW, h: m.mH, alt: m.mAlt, variants: m.mVariants }, base) : null;
}

export function toImg(m: MediaCols, base: string, alt?: string | null): Img | null {
  if (!m.mKey) return null;
  let variants: Variant[] = [];
  try {
    variants = m.mVariants ? (JSON.parse(m.mVariants) as Variant[]) : [];
  } catch {
    variants = [];
  }
  const set = (fmt: string) =>
    variants
      .filter((v) => v.fmt === fmt)
      .sort((a, b) => a.w - b.w)
      .map((v) => `${base}${v.key} ${v.w}w`)
      .join(', ') || undefined;
  return {
    src: base + m.mKey,
    width: m.mW,
    height: m.mH,
    alt: alt ?? m.mAlt ?? '',
    avif: set('avif'),
    webp: set('webp'),
    lqip: m.mLqip,
  };
}

const json = <T>(s: string | null | undefined, fallback: T): T => {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

interface MenuRow {
  id: number;
  menuId: number;
  location: string | null;
  parentId: number | null;
  kind: string;
  label: string | null;
  url: string | null;
  target: string | null;
  rel: string | null;
  cls: string | null;
  ref: string | null;
}

export function buildMenus(rows: MenuRow[]): Record<string, MenuNode[]> {
  const nodes = new Map<number, MenuNode & { menuId: number; parentId: number | null }>();
  for (const r of rows) {
    let url = r.url ?? '';
    let label = r.label ?? '';
    if (r.kind === 'post' || r.kind === 'term' || r.kind === 'archive') {
      const ref = json<[string, string] | null>(r.ref, null);
      if (!ref?.[0]) continue; // unpublished/deleted target: skip the item (and its children)
      url = ref[0];
      label = label || ref[1];
    } else if (r.kind === 'home') {
      url = '/';
      label = label || 'Home';
    }
    if (!url) continue;
    nodes.set(r.id, {
      label,
      url,
      target: r.target === '_blank' ? '_blank' : null,
      rel: r.rel,
      cls: r.cls,
      children: [],
      menuId: r.menuId,
      parentId: r.parentId,
    });
  }
  const roots = new Map<number, MenuNode[]>();
  for (const n of nodes.values()) {
    const parent = n.parentId ? nodes.get(n.parentId) : undefined;
    if (n.parentId && !parent) continue; // orphan of a skipped item
    (parent ? parent.children : (roots.get(n.menuId) ?? roots.set(n.menuId, []).get(n.menuId)!)).push(n);
  }
  const out: Record<string, MenuNode[]> = {};
  const strip = (list: MenuNode[]): MenuNode[] =>
    list.map((n) => ({
      label: n.label,
      url: n.url,
      target: n.target,
      rel: n.rel,
      cls: n.cls,
      children: strip(n.children),
    }));
  for (const r of rows) {
    if (out[`menu-${r.menuId}`]) continue;
    const list = strip(roots.get(r.menuId) ?? []);
    out[`menu-${r.menuId}`] = list;
    if (r.location) out[r.location] = list;
  }
  return out;
}

export function maxNeeds(sidebars: Part<SidebarData>[]): Needs {
  const needs: Needs = { recent: [], terms: [], related: 3 };
  const seen = new Set<string>();
  for (const sb of sidebars)
    for (const w of sb.data.widgets) {
      if (w.type === 'recent-posts' && !seen.has(`${w.postType}:${w.count}`)) {
        seen.add(`${w.postType}:${w.count}`);
        needs.recent.push({ postType: w.postType, count: w.count });
      } else if (w.type === 'terms' && !needs.terms.includes(w.taxonomy)) needs.terms.push(w.taxonomy);
      else if (w.type === 'related') needs.related = Math.max(needs.related, w.count);
    }
  return needs;
}

/** The tags for the site's analytics and ads settings, then its own code. Ids are validated, so safe to print. */
function siteCodeHtml(c: SiteCode): SiteTheme['codeHtml'] {
  if (!codeActive(c)) return null;
  let head = '';
  let body = '';
  if (c.gtm) {
    head += `<script>(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],j=d.createElement(s);j.async=true;j.src='https://www.googletagmanager.com/gtm.js?id='+i;f.parentNode.insertBefore(j,f)})(window,document,'script','dataLayer','${c.gtm}')</script>`;
    body += `<noscript><iframe src="https://www.googletagmanager.com/ns.html?id=${c.gtm}" height="0" width="0" hidden></iframe></noscript>`;
  }
  if (c.ga4)
    head += `<script async src="https://www.googletagmanager.com/gtag/js?id=${c.ga4}"></script><script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments)}gtag('js',new Date());gtag('config','${c.ga4}')</script>`;
  if (c.adsense)
    head += `<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${c.adsense}" crossorigin="anonymous"></script>`;
  return { head: head + c.head, body: body + c.body };
}

const themeCache = new IsolateCache<SiteTheme>(10 * 60_000, 200);

export function clearThemeCache() {
  themeCache.clear();
}

export async function loadSiteTheme(
  db: D1Handle,
  site: { id: number; name: string; locale: string; timezone: string },
  gen: number,
  env: { MEDIA_HOST: string; ENVIRONMENT: string },
): Promise<SiteTheme> {
  const key = `${site.id}:${gen}`;
  const hit = themeCache.get(key);
  if (hit) return hit;

  const q = publicDal(db, site.id);
  const [settingsR, partsR, menusR, typesR, taxR] = await db.batch([
    q.settings([...SETTINGS_KEYS]),
    q.parts(),
    q.menuItems(),
    q.types(),
    q.taxonomies(),
  ]);
  const settings = new Map<string, unknown>();
  for (const r of (settingsR?.results ?? []) as Array<{ key: string; value: string }>)
    settings.set(r.key, json(r.value, null));

  const identity = Identity.safeParse(settings.get('site.identity') ?? {});
  const idv = identity.success ? identity.data : Identity.parse({});
  const reading = Reading.safeParse(settings.get('reading') ?? {});

  const headers: Part<HeaderData>[] = [];
  const footers: Part<FooterData>[] = [];
  const sidebars: Part<SidebarData>[] = [];
  const hooks: Part<HookData>[] = [];
  for (const r of (partsR?.results ?? []) as Array<{
    id: number;
    kind: string;
    name: string;
    data: string;
    conditions: string;
    hook: string | null;
    priority: number;
  }>) {
    if (!(PART_KINDS as readonly string[]).includes(r.kind)) continue;
    const kind = r.kind as keyof typeof PartData;
    const data = PartData[kind].safeParse(json(r.data, {}));
    const cond = Conditions.safeParse(json(r.conditions, { all: true }));
    if (!data.success || !cond.success) continue; // never let one bad row break the site
    const part = {
      id: r.id,
      name: r.name,
      conditions: cond.data,
      priority: r.priority,
      hook: r.hook as HookName | null,
    };
    if (kind === 'header') headers.push({ ...part, data: data.data as HeaderData });
    else if (kind === 'footer') footers.push({ ...part, data: data.data as FooterData });
    else if (kind === 'sidebar') sidebars.push({ ...part, data: data.data as SidebarData });
    else hooks.push({ ...part, data: data.data as HookData });
  }

  const seo = parseSeoSettings(settings.get('seo'));
  const base = mediaBase(env);
  const mediaIds = [idv.logoMediaId, idv.iconMediaId, seo.social.imageId].filter((x): x is number => !!x);
  const media = new Map<number, MediaCols>();
  if (mediaIds.length) {
    const { results } = await q.mediaByIds(mediaIds).all<MediaCols & { id: number }>();
    for (const m of results) media.set(m.id, m);
  }
  const logoRow = idv.logoMediaId ? media.get(idv.logoMediaId) : undefined;
  const iconRow = idv.iconMediaId ? media.get(idv.iconMediaId) : undefined;

  const theme: ThemeData = {
    site: {
      name: site.name,
      lang: site.locale,
      timezone: site.timezone,
      origin: '',
      identity: idv,
      logo: logoRow ? toImg(logoRow, base, site.name) : null,
      icon: iconRow?.mKey ? base + iconRow.mKey : null,
      cssHref: ATLAS_CSS,
    },
    customizer: parseCustomizer(settings.get('theme.atlas')),
    headers,
    footers,
    sidebars,
    hooks,
    menus: buildMenus((menusR?.results ?? []) as unknown as MenuRow[]),
  };
  const code = parseSiteCode(settings.get('code'));
  const out: SiteTheme = {
    gen,
    code,
    codeHtml: siteCodeHtml(code),
    discussion: parseDiscussion(settings.get('discussion')),
    theme,
    reading: reading.success ? reading.data : Reading.parse({}),
    types: ((typesR?.results ?? []) as Array<Record<string, unknown>>).map((t) => ({
      name: String(t.name),
      label: String(t.label),
      hasArchive: !!t.hasArchive,
      public: !!t.public,
      base: String(t.base),
      hierarchical: !!t.hierarchical,
    })),
    taxonomies: ((taxR?.results ?? []) as Array<Record<string, unknown>>).map((t) => ({
      name: String(t.name),
      label: String(t.label),
      public: !!t.public,
      hierarchical: !!t.hierarchical,
      objectTypes: json<string[]>(t.objectTypes as string, ['post']),
    })),
    maxNeeds: maxNeeds(sidebars),
    seo,
    socialImage: seo.social.imageId ? mediaImage(media.get(seo.social.imageId), base) : null,
    logoImage: logoRow?.mKey
      ? { url: base + logoRow.mKey, width: logoRow.mW, height: logoRow.mH, alt: site.name }
      : null,
  };
  themeCache.set(key, out);
  return out;
}
