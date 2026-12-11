/**
 * Render one public URL from D1 (the cache-miss / stale path, ARCHITECTURE §1.2 steps 5–6).
 *
 * Round trips: (1) versions + route resolution, (2) page details + every listing the theme might need,
 * plus a one-off theme-data batch per render generation per isolate. Listing dependencies are recorded
 * for exactly the listings the chosen layout uses (§1.3), and the stamp is taken from the versions read
 * in (1) — never from the isolate's possibly-older copy — so stamps only move forward.
 */

import { autoExcerpt } from '@masterpress/shared/publish';
import {
  collectNeeds,
  inlineCss,
  type NeedsData,
  type PageContext,
  type Paging,
  type PostCard,
  type PostOverrides,
  type RenderInput,
  renderPage,
  resolveLayout,
  type SinglePost,
  speculationRules,
  type TermLink,
} from '@masterpress/theme-atlas';
import { versionStore } from '../core/version-store';
import { DepTracker, type PageStamp, parseVersionsRow, type SiteVersions } from '../core/versions';
import type { D1Handle } from '../db/dal/model';
import { type CardRow, publicDal, type SingleRow, type TermRow } from '../db/dal/public';
import type { Env } from '../env';
import { mediaBase } from '../lib/media-url';
import { cspFor, sha256b64, strongEtag } from './http';
import { loadSiteTheme, type SiteTheme, toImg } from './theme-data';

export interface RenderSite {
  id: number;
  name: string;
  shard: string;
  locale: string;
  timezone: string;
}

export type RenderResult =
  | {
      kind: 'page';
      status: 200 | 404;
      html: string;
      etag: string;
      csp: string;
      stamp: PageStamp;
      /** Single posts/pages and listings go to R2; 404s and search results only to the edge cache. */
      storable: boolean;
    }
  | { kind: 'redirect'; status: 301 | 302 | 307 | 308; location: string; stamp: PageStamp }
  | { kind: 'gone'; stamp: PageStamp };

const WORDS_PER_MINUTE = 230;
const SEARCH_LIMIT = 20;
const MAX_PAGE = 1000;

const parse = <T>(s: string | null | undefined, fallback: T): T => {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

function contentHandles(env: Env, shard: string): { db: D1Handle; control: D1Handle; shared: boolean } {
  const control = env.DB.withSession('first-primary');
  if (shard === 'DB') return { db: control, control, shared: true };
  const b = (env as unknown as Record<string, D1Database | undefined>)[shard];
  if (!b || !/^DB_\d+$/.test(shard)) throw new Error(`Shard ${shard} is not bound`);
  return { db: b.withSession('first-primary'), control, shared: false };
}

/** Prefix-searchable FTS5 query pinned to the site: `scope:s12 AND {title body}:("foo"* AND "bar"*)`. */
export function ftsQuery(siteId: number, q: string): string | null {
  const tokens = q
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 2)
    .slice(0, 8);
  if (!tokens.length) return null;
  return `scope:s${siteId} AND {title body}:(${tokens.map((t) => `"${t}"*`).join(' AND ')})`;
}

export async function renderPath(
  env: Env,
  site: RenderSite,
  origin: string,
  path: string,
  query: string | null,
  /** Admin preview: swap in a draft theme (customizer, parts, identity, reading). Never stored. */
  draft?: (st: SiteTheme) => SiteTheme,
): Promise<RenderResult> {
  const { db, control, shared } = contentHandles(env, site.shard);
  const q = publicDal(db, site.id);
  const base = mediaBase(env);

  // ── (1) versions + resolution ──
  const pm = /^(.*?)\/page\/(\d{1,5})$/.exec(path);
  const listPath = pm ? pm[1] || '/' : path;
  const page = pm ? Number(pm[2]) : 1;
  const isSearch = path === '/search';
  const lookup = !isSearch && listPath !== '/';

  const stmts: D1PreparedStatement[] = [];
  if (shared) stmts.push(q.versions(control));
  if (lookup)
    stmts.push(q.postByPath(listPath), q.termByPath(listPath), q.redirectExact(path), q.redirectPrefix(path));
  const [r1, vRow] = await Promise.all([
    stmts.length ? db.batch(stmts) : Promise.resolve([] as D1Result[]),
    shared
      ? Promise.resolve(null)
      : q.versions(control).first<{ cv: number; lv: string; gen: number; cfg: number }>(),
  ]);
  let i = 0;
  const versionsRow = shared
    ? (r1[i++]?.results[0] as { cv: number; lv: string; gen: number; cfg: number })
    : vRow;
  if (!versionsRow) throw new Error('site vanished');
  const dbv: SiteVersions = versionStore.observe(site.id, parseVersionsRow(versionsRow));
  const post = lookup ? (r1[i++]?.results[0] as SingleRow | undefined) : undefined;
  const term = lookup ? (r1[i++]?.results[0] as TermRow | undefined) : undefined;
  const exact = lookup
    ? (r1[i++]?.results[0] as { target: string | null; status: number } | undefined)
    : undefined;
  const prefix = lookup
    ? (r1[i++]?.results[0] as { source: string; target: string | null; status: number } | undefined)
    : undefined;

  const loaded = await loadSiteTheme(db, site, dbv.gen, env);
  const st = draft ? draft(loaded) : loaded;
  const deps = new DepTracker();
  const stampOf = (): PageStamp => ({ cv: dbv.cv, gen: dbv.gen, deps: deps.stamp(dbv, ['post']) });

  if (pm && page === 1) return { kind: 'redirect', status: 301, location: listPath, stamp: stampOf() };

  // ── route ──
  type Route =
    | { r: 'single'; row: SingleRow; isFront: boolean }
    | { r: 'home'; isFront: boolean; title: string; seoId: number | null }
    | { r: 'term'; term: TermRow }
    | { r: 'type'; type: string; label: string }
    | { r: 'author'; slug: string }
    | { r: 'search' }
    | { r: '404' };
  let route: Route = { r: '404' };
  const reading = st.reading;
  const frontId = reading.front === 'page' ? reading.frontPageId : null;

  if (isSearch) route = { r: 'search' };
  else if (listPath === '/') {
    if (frontId) {
      const row = await q.postById(frontId).first<SingleRow>();
      route =
        row && page === 1
          ? { r: 'single', row, isFront: true }
          : { r: 'home', isFront: true, title: site.name, seoId: null };
    } else route = { r: 'home', isFront: true, title: site.name, seoId: null };
  } else if (post) {
    if (frontId && post.id === frontId)
      return { kind: 'redirect', status: 301, location: '/', stamp: stampOf() };
    if (reading.postsPageId && post.id === reading.postsPageId)
      route = { r: 'home', isFront: false, title: post.title, seoId: post.id };
    else if (page === 1) route = { r: 'single', row: post, isFront: false };
  } else if (term && st.taxonomies.find((t) => t.name === term.taxonomy)?.public !== false) {
    route = { r: 'term', term };
  } else {
    const type = st.types.find(
      (t) => t.base && `/${t.base}` === listPath && t.hasArchive && t.public && t.name !== 'page',
    );
    const author = /^\/author\/([\p{L}\p{N}-]{1,200})$/u.exec(listPath);
    if (type) route = { r: 'type', type: type.name, label: type.label };
    else if (author) route = { r: 'author', slug: author[1]! };
  }

  if (page > MAX_PAGE) route = { r: '404' };
  if (route.r === '404' && page === 1) {
    if (exact) {
      if (exact.status === 410 || !exact.target) return { kind: 'gone', stamp: stampOf() };
      return { kind: 'redirect', status: exact.status as 301, location: exact.target, stamp: stampOf() };
    }
    if (prefix?.target) {
      if (prefix.status === 410) return { kind: 'gone', stamp: stampOf() };
      return {
        kind: 'redirect',
        status: prefix.status as 301,
        location: prefix.target + path.slice(prefix.source.length),
        stamp: stampOf(),
      };
    }
  }

  // ── (2) details + listings in one batch ──
  const needsMax = st.maxNeeds;
  const per = reading.perPage;
  const offset = (page - 1) * per;
  const batch: D1PreparedStatement[] = [];
  const slots: Record<string, number> = {};
  const add = (name: string, s: D1PreparedStatement) => {
    slots[name] = batch.length;
    batch.push(s);
  };

  let authorRow: { userId: number; name: string; slug: string; bio: string | null } | null = null;
  if (route.r === 'author') {
    authorRow = await q.authorBySlug(route.slug).first();
    if (!authorRow) route = { r: '404' };
  }

  if (route.r === 'single') {
    const row = route.row;
    add('terms', q.postTerms(row.id));
    add('layout', q.layoutMeta(row.id));
    add('seo', q.seo('post', row.id));
    if (row.parentId) add('ancestors', q.ancestors(row.parentId));
    add('prev', q.neighbour(row.type, row.publishedAt, row.id, 'prev'));
    add('next', q.neighbour(row.type, row.publishedAt, row.id, 'next'));
    if (needsMax.related) add('related', q.related(row.id, needsMax.related));
  } else if (route.r === 'home') {
    add('list', q.latest('post', per, offset));
    add('count', q.countType('post'));
    if (route.seoId) add('seo', q.seo('post', route.seoId));
  } else if (route.r === 'term') {
    add('list', q.byTerm(route.term.id, per, offset));
    add('seo', q.seo('term', route.term.id));
  } else if (route.r === 'type') {
    add('list', q.latest(route.type, per, offset));
    add('count', q.countType(route.type));
  } else if (route.r === 'author' && authorRow) {
    add('list', q.byAuthor(authorRow.userId, per, offset));
    add('count', q.countAuthor(authorRow.userId));
  } else if (route.r === 'search' && query) {
    const m = ftsQuery(site.id, query);
    if (m) add('list', q.search(m, SEARCH_LIMIT));
  }
  for (const n of needsMax.recent) add(`recent:${n.postType}:${n.count}`, q.latest(n.postType, n.count));
  for (const t of needsMax.terms) add(`terms:${t}`, q.termList(t));

  const r2 = batch.length ? await db.batch(batch) : [];
  const rows = <T>(name: string): T[] => {
    const at = slots[name];
    return at === undefined ? [] : ((r2[at]?.results ?? []) as T[]);
  };

  const card = (r: CardRow): PostCard => ({
    id: r.id,
    type: r.type,
    title: r.title,
    url: r.path,
    excerpt: r.excerpt?.trim() || autoExcerpt(r.lead ?? '', 200),
    publishedAt: r.publishedAt,
    updatedAt: r.updatedAt,
    author: r.authorName
      ? { name: r.authorName, url: r.authorSlug ? `/author/${r.authorSlug}` : null }
      : null,
    image: toImg(r, base),
    terms: parse<Array<{ id: number; name: string; path: string }>>(r.cats, []).map((t) => ({
      id: t.id,
      name: t.name,
      url: t.path,
    })),
    readingMinutes: Math.max(1, Math.round(r.wordCount / WORDS_PER_MINUTE)),
  });
  const paging = (total: number, basePath: string): Paging => ({
    page,
    totalPages: Math.max(1, Math.ceil(total / per)),
    base: basePath,
  });

  // ── context ──
  let ctx: PageContext;
  let seo:
    | { title: string | null; description: string | null; canonical: string | null; robots: string | null }
    | undefined;
  let titleBase = site.name;
  let ogImage: string | null = null;
  let storable = true;
  const rowCount = (name: string) => (rows<{ n: number }>(name)[0]?.n ?? 0) as number;

  switch (route.r) {
    case 'single': {
      const row = route.row;
      const terms = rows<{ id: number; taxonomy: string; name: string; path: string }>('terms');
      seo = rows<typeof seo & object>('seo')[0];
      const primaryId = (rows<{ primaryTermId: number | null }>('seo')[0]?.primaryTermId ?? null) as
        | number
        | null;
      const termLinks: TermLink[] = terms.map((t) => ({ id: t.id, name: t.name, url: t.path }));
      const cats = terms.filter((t) => t.taxonomy === 'category');
      const primary = cats.find((t) => t.id === primaryId) ?? cats[0] ?? null;
      const overrides = parse<PostOverrides>(rows<{ v: string }>('layout')[0]?.v, {});
      const nb = (name: string): PostCard | null => {
        const n = rows<{ id: number; title: string; path: string }>(name)[0];
        return n
          ? {
              id: n.id,
              type: row.type,
              title: n.title,
              url: n.path,
              excerpt: '',
              publishedAt: 0,
              updatedAt: 0,
              author: null,
              image: null,
              terms: [],
              readingMinutes: 0,
            }
          : null;
      };
      const sp: SinglePost = {
        ...card(row),
        html: row.contentHtml ?? '',
        headings: headingsOf(row.contentHtml ?? ''),
        primaryTerm: primary ? { id: primary.id, name: primary.name, url: primary.path } : null,
        ancestors: rows<{ title: string; path: string }>('ancestors').map((a) => ({
          title: a.title,
          url: a.path,
        })),
        overrides: typeof overrides === 'object' && overrides ? overrides : {},
        terms: termLinks,
      };
      if (row.authorBio && sp.author) sp.author.bio = row.authorBio;
      ctx = { kind: 'single', post: sp, isFront: route.isFront, prev: nb('prev'), next: nb('next') };
      titleBase = route.isFront ? site.name : `${row.title} – ${site.name}`;
      ogImage = sp.image?.src ?? null;
      break;
    }
    case 'home': {
      deps.add('type:post');
      const list = rows<CardRow>('list').map(card);
      ctx = {
        kind: 'home',
        posts: list,
        paging: paging(rowCount('count'), route.isFront ? '/' : listPath),
        isFront: route.isFront,
        title: route.title,
      };
      seo = rows<typeof seo & object>('seo')[0];
      titleBase = route.isFront
        ? st.theme.site.identity.tagline
          ? `${site.name} – ${st.theme.site.identity.tagline}`
          : site.name
        : `${route.title} – ${site.name}`;
      break;
    }
    case 'term': {
      deps.add(`term:${route.term.id}`);
      ctx = {
        kind: 'archive',
        archive: {
          by: 'term',
          title: route.term.name,
          description: route.term.description ?? '',
          termId: route.term.id,
        },
        posts: rows<CardRow>('list').map(card),
        paging: paging(route.term.postCount, listPath),
      };
      seo = rows<typeof seo & object>('seo')[0];
      titleBase = `${route.term.name} – ${site.name}`;
      break;
    }
    case 'type':
      deps.add(`type:${route.type}`);
      ctx = {
        kind: 'archive',
        archive: { by: 'type', title: route.label, description: '', type: route.type },
        posts: rows<CardRow>('list').map(card),
        paging: paging(rowCount('count'), listPath),
      };
      titleBase = `${route.label} – ${site.name}`;
      break;
    case 'author':
      deps.add('type:post');
      ctx = {
        kind: 'archive',
        archive: { by: 'author', title: authorRow!.name, description: authorRow!.bio ?? '' },
        posts: rows<CardRow>('list').map(card),
        paging: paging(rowCount('count'), listPath),
      };
      titleBase = `${authorRow!.name} – ${site.name}`;
      break;
    case 'search':
      storable = false;
      ctx = {
        kind: 'search',
        query: query ?? '',
        posts: rows<CardRow>('list').map(card),
        paging: { page: 1, totalPages: 1, base: '/search' },
      };
      titleBase = query ? `Search results for “${query}” – ${site.name}` : `Search – ${site.name}`;
      break;
    default:
      return notFound();
  }

  // Empty listing pages beyond the last page are 404s.
  if ((ctx.kind === 'home' || ctx.kind === 'archive') && page > ctx.paging.totalPages) return notFound();

  return finish(ctx, {
    title: seo?.title || titleBase,
    description:
      seo?.description || fallbackDescription(ctx, site.name, st.theme.site.identity.tagline, page),
    canonical: seo?.canonical || origin + path,
    robots: robotsOf(seo?.robots) ?? (ctx.kind === 'search' ? 'noindex, follow' : null),
    ogImage,
    storable,
    status: 200,
  });

  function notFound(): RenderResult | Promise<RenderResult> {
    return finish(
      { kind: '404' },
      {
        title: `Page not found – ${site.name}`,
        description: '',
        canonical: null,
        robots: 'noindex',
        ogImage: null,
        storable: false,
        status: 404,
      },
    );
  }

  async function finish(
    ctx: PageContext,
    o: {
      title: string;
      description: string;
      canonical: string | null;
      robots: string | null;
      ogImage: string | null;
      storable: boolean;
      status: 200 | 404;
    },
  ): Promise<RenderResult> {
    const theme = { ...st.theme, site: { ...st.theme.site, origin } };
    const layout = resolveLayout(theme, ctx);
    const needs = collectNeeds(theme, layout, ctx);
    const data: NeedsData = { recent: {}, terms: {}, related: [] };
    for (const n of needs.recent) {
      deps.add(`type:${n.postType}`);
      data.recent[`${n.postType}:${n.count}`] = rows<CardRow>(`recent:${n.postType}:${n.count}`).map(card);
    }
    for (const t of needs.terms) {
      // Term counts change when posts of the taxonomy's object types are (un)published.
      for (const ot of st.taxonomies.find((x) => x.name === t)?.objectTypes ?? ['post'])
        deps.add(`type:${ot}`);
      data.terms[t] = termTree(rows<TermRow>(`terms:${t}`));
    }
    if (ctx.kind === 'single') {
      if (needs.related) {
        for (const t of ctx.post.terms) deps.add(`term:${t.id}`);
        data.related = rows<CardRow>('related').slice(0, needs.related).map(card);
      }
      if (layout.single?.prevNext) deps.add(`type:${ctx.post.type}`);
      else {
        ctx.prev = null;
        ctx.next = null;
      }
    }
    const css = inlineCss(theme, layout);
    const spec = speculationRules(theme.customizer.prefetch);
    const input: RenderInput = {
      theme,
      ctx,
      data,
      path,
      head: {
        title: o.title,
        description: o.description,
        canonical: o.canonical,
        robots: o.robots,
        ogImage: o.ogImage,
      },
      inlineCss: css,
      speculation: spec,
    };
    const html = renderPage(input, layout);
    const [cssHash, specHash, etag] = await Promise.all([
      sha256b64(css),
      spec ? sha256b64(spec) : Promise.resolve(null),
      strongEtag(html),
    ]);
    return {
      kind: 'page',
      status: o.status,
      html,
      etag,
      csp: cspFor(env, cssHash, specHash),
      stamp: stampOf(),
      storable: o.storable,
    };
  }
}

/** h2/h3 with ids, from the stored HTML (cheap regex; the walker emits a fixed shape). */
/** Every indexable page gets a meta description: the SEO field, else one derived from the page. */
function fallbackDescription(ctx: PageContext, siteName: string, tagline: string, page: number): string {
  const paged = page > 1 ? ` Page ${page}.` : '';
  switch (ctx.kind) {
    case 'single':
      return ctx.post.excerpt || `${ctx.post.title} – ${siteName}`;
    case 'home':
      return `${tagline || `The latest posts from ${siteName}.`}${paged}`;
    case 'archive': {
      const d = ctx.archive.description.trim();
      const by = ctx.archive.by === 'author' ? `Posts by ${ctx.archive.title}` : `${ctx.archive.title}`;
      return `${d || `${by} on ${siteName}.`}${paged}`;
    }
    case 'search':
      return `Search ${siteName}.`;
    default:
      return '';
  }
}

export function headingsOf(html: string): SinglePost['headings'] {
  const out: SinglePost['headings'] = [];
  for (const m of html.matchAll(/<h([2-4]) id="([^"]+)">(.*?)<\/h\1>/g)) {
    const text = m[3]!
      .replace(/<[^>]+>/g, '')
      .replace(/&(amp|lt|gt|quot|#39);/g, (_, e: string) =>
        e === 'amp' ? '&' : e === 'lt' ? '<' : e === 'gt' ? '>' : e === 'quot' ? '"' : "'",
      );
    out.push({ level: Number(m[1]), id: m[2]!, text });
    if (out.length >= 60) break;
  }
  return out;
}

function termTree(rows: TermRow[]): TermLink[] {
  const children = new Map<number | null, TermRow[]>();
  const ids = new Set(rows.map((r) => r.id));
  for (const r of rows) {
    const p = r.parentId && ids.has(r.parentId) ? r.parentId : null;
    const list = children.get(p) ?? [];
    list.push(r);
    children.set(p, list);
  }
  const out: TermLink[] = [];
  const walk = (p: number | null, depth: number) => {
    for (const r of children.get(p) ?? []) {
      out.push({ id: r.id, name: r.name, url: r.path, count: r.postCount, depth });
      if (depth < 4) walk(r.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

function robotsOf(raw: string | null | undefined): string | null {
  const r = parse<{ index?: boolean; follow?: boolean } | null>(raw, null);
  if (!r) return null;
  const parts = [r.index === false ? 'noindex' : null, r.follow === false ? 'nofollow' : null].filter(
    Boolean,
  );
  return parts.length ? parts.join(', ') : null;
}
