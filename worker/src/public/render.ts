/**
 * Render one public URL from D1 (the cache-miss / stale path, ARCHITECTURE §1.2 steps 5–6).
 *
 * Round trips: (1) versions + route resolution, (2) page details + every listing the theme might need,
 * plus a one-off theme-data batch per render generation per isolate. Listing dependencies are recorded
 * for exactly the listings the chosen layout uses (§1.3), and the stamp is taken from the versions read
 * in (1) — never from the isolate's possibly-older copy — so stamps only move forward.
 */

import { pageLocale } from '@masterpress/shared/content';
import { autoExcerpt } from '@masterpress/shared/publish';
import { commentsOpen } from '@masterpress/shared/schemas';
import {
  type CommentView,
  collectNeeds,
  type HeadInfo,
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
import { IsolateCache } from '../core/isolate-cache';
import { versionStore } from '../core/version-store';
import { DepTracker, type PageStamp, parseVersionsRow, type SiteVersions } from '../core/versions';
import { type CommentRow, commentsDal } from '../db/dal/comments';
import type { D1Handle } from '../db/dal/model';
import { type CardRow, publicDal, type SingleRow, type TermRow } from '../db/dal/public';
import { redirectRuntimeDal } from '../db/dal/seo';
import type { Env } from '../env';
import { mediaBase } from '../lib/media-url';
import { clock } from '../lib/time';
import { buildHead, type SeoPage, type SeoRow, type SeoSite, shareImage } from '../seo/head';
import type { LdImage } from '../seo/jsonld';
import { matchRedirect, type RedirectRule } from '../seo/redirects';
import {
  cspFor,
  MAX_SEARCH_PAGE,
  openCsp,
  type SearchQuery,
  searchQueryString,
  sha256b64,
  strongEtag,
} from './http';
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
      /** Defaults to HTML; documents (sitemaps, robots.txt…) set their own. */
      contentType?: string;
    }
  | {
      kind: 'redirect';
      status: 301 | 302 | 307 | 308;
      location: string;
      /** Rule that produced it (hit counter); absent for built-in canonical redirects. */
      redirectId?: number;
      stamp: PageStamp;
    }
  | { kind: 'gone'; redirectId?: number; stamp: PageStamp };

const WORDS_PER_MINUTE = 230;
const SEARCH_LIMIT = 20;
/** Results are counted up to here: enough for MAX_SEARCH_PAGE pages. */
const SEARCH_CAP = SEARCH_LIMIT * MAX_SEARCH_PAGE;
const MAX_PAGE = 1000;

const parse = <T>(s: string | null | undefined, fallback: T): T => {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

export function contentHandles(
  env: Env,
  shard: string,
): { db: D1Handle; control: D1Handle; shared: boolean } {
  const control = env.DB.withSession('first-primary');
  if (shard === 'DB') return { db: control, control, shared: true };
  const b = (env as unknown as Record<string, D1Database | undefined>)[shard];
  if (!b || !/^DB_\d+$/.test(shard)) throw new Error(`Shard ${shard} is not bound`);
  return { db: b.withSession('first-primary'), control, shared: false };
}

/**
 * Prefix-searchable FTS5 query pinned to the site (and optionally one content type):
 * `scope:"s12" AND scope:"tpage" AND {title body}:("foo"* AND "bar"*)`.
 */
export function ftsQuery(siteId: number, q: string, type?: string | null): string | null {
  const tokens = q
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 2)
    .slice(0, 8);
  if (!tokens.length) return null;
  // The type name passes through the same tokenizer as the stored scope, so a quoted phrase matches
  // names that split into several tokens (`case_study` → "tcase study").
  const scope = `scope:s${siteId}${type ? ` AND scope:"t${type.replace(/"/g, '')}"` : ''}`;
  return `${scope} AND {title body}:(${tokens.map((t) => `"${t}"*`).join(' AND ')})`;
}

/** A site's regex rules, cached per isolate until the redirect set changes (config version). */
const regexCache = new IsolateCache<RedirectRule[]>(10 * 60_000, 200);
async function regexRules(db: D1Handle, siteId: number, cfg: number): Promise<RedirectRule[]> {
  const key = `${siteId}:${cfg}`;
  const hit = regexCache.get(key);
  if (hit) return hit;
  const { results } = await redirectRuntimeDal(db, siteId).regexRules().all<RedirectRule>();
  regexCache.set(key, results);
  return results;
}

export async function renderPath(
  env: Env,
  site: RenderSite,
  origin: string,
  path: string,
  query: SearchQuery | null,
  /** Admin preview: swap in a draft theme (customizer, parts, identity, reading). Never stored. */
  draft?: (st: SiteTheme) => SiteTheme,
  /**
   * Admin post preview: render this post whatever its status (draft, pending, scheduled, private),
   * optionally with unsaved edits on top. `path` is ignored. Nothing is stored or cached.
   */
  preview?: { postId: number; title?: string; excerpt?: string; contentHtml?: string },
): Promise<RenderResult> {
  const { db, control, shared } = contentHandles(env, site.shard);
  const q = publicDal(db, site.id);
  const base = mediaBase(env);

  // ── (1) versions + resolution ──
  const pm = /^(.*?)\/page\/(\d{1,5})$/.exec(path);
  const listPath = pm ? pm[1] || '/' : path;
  const page = pm ? Number(pm[2]) : 1;
  const isSearch = path === '/search';
  const lookup = !preview && !isSearch && listPath !== '/';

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
  const exact = lookup ? (r1[i++]?.results[0] as RedirectRule | undefined) : undefined;
  const prefix = lookup ? (r1[i++]?.results[0] as RedirectRule | undefined) : undefined;

  const loaded = await loadSiteTheme(db, site, dbv.gen, env);
  const st = draft ? draft(loaded) : loaded;
  const deps = new DepTracker();
  const stampOf = (): PageStamp => ({ cv: dbv.cv, gen: dbv.gen, deps: deps.stamp(dbv, ['post']) });
  // Search filters: public content types; an unknown ?type= means "all".
  const searchable = st.types.filter((t) => t.public);
  const searchType = query?.type && searchable.some((t) => t.name === query.type) ? query.type : null;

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

  if (preview) {
    const row = await q.postAnyById(preview.postId).first<SingleRow>();
    if (row) {
      route = {
        r: 'single',
        isFront: false,
        row: {
          ...row,
          path: row.path ?? `/_preview/${row.id}`,
          title: preview.title ?? row.title,
          excerpt: preview.excerpt ?? row.excerpt,
          contentHtml: preview.contentHtml ?? row.contentHtml,
          // A draft has no date yet: show the one it would get now.
          publishedAt: row.publishedAt || clock.now(),
        },
      };
    }
  } else if (isSearch) route = { r: 'search' };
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
  if (route.r === '404' && page === 1 && path !== '/search') {
    const regex = exact || prefix ? [] : await regexRules(db, site.id, dbv.cfg);
    const hit = matchRedirect(path, exact, prefix, regex);
    if (hit?.status === 410) return { kind: 'gone', redirectId: hit.id, stamp: stampOf() };
    if (hit?.location)
      return {
        kind: 'redirect',
        status: hit.status,
        location: hit.location,
        redirectId: hit.id,
        stamp: stampOf(),
      };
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
    add('special', q.specialMeta(row.id));
    add('seo', q.seo('post', row.id));
    if (row.translationGroup) add('translations', q.translations(row.translationGroup));
    if (row.parentId) add('ancestors', q.ancestors(row.parentId));
    add('prev', q.neighbour(row.type, row.publishedAt, row.id, 'prev'));
    add('next', q.neighbour(row.type, row.publishedAt, row.id, 'next'));
    if (st.discussion.enabled) add('comments', commentsDal(db, site.id).approvedFor(row.id));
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
  } else if (route.r === 'search' && query?.q) {
    const m = ftsQuery(site.id, query.q, searchType);
    if (m) {
      add('list', q.search(m, SEARCH_LIMIT, (query.page - 1) * SEARCH_LIMIT));
      add('count', q.searchCount(m, SEARCH_CAP));
    }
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
  let sp: SeoPage;
  let storable = true;
  const rowCount = (name: string) => (rows<{ n: number }>(name)[0]?.n ?? 0) as number;
  const seoRow = () => rows<SeoRow>('seo')[0] ?? null;
  const tagline = st.theme.site.identity.tagline;
  const home = { name: 'Home', url: '/' };
  const listing = (posts: PostCard[]) => posts.map((x) => ({ url: x.url, name: x.title }));

  switch (route.r) {
    case 'single': {
      const row = route.row;
      const terms = rows<{ id: number; taxonomy: string; name: string; path: string }>('terms');
      const seoR = seoRow();
      const primaryId = seoR?.primaryTermId ?? null;
      const termLinks: TermLink[] = terms.map((t) => ({ id: t.id, name: t.name, url: t.path }));
      const cats = terms.filter((t) => t.taxonomy === 'category');
      const primary = cats.find((t) => t.id === primaryId) ?? cats[0] ?? null;
      const special = new Map(rows<{ k: string; v: string | null }>('special').map((m) => [m.k, m.v]));
      const overrides = parse<PostOverrides>(special.get('_mp_layout'), {});
      const struct = parse<{
        faq?: Array<{ q: string; a: string }>;
        videos?: Array<{ provider: 'youtube' | 'vimeo'; id: string; title: string }>;
      }>(special.get('_mp_struct'), {});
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
      const single: SinglePost = {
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
      if (row.authorBio && single.author) single.author.bio = row.authorBio;
      ctx = { kind: 'single', post: single, isFront: route.isFront, prev: nb('prev'), next: nb('next') };
      const crumbs = [home];
      if (!route.isFront) {
        if (row.type === 'post' && primary) crumbs.push({ name: primary.name, url: primary.path });
        for (const a of single.ancestors) crumbs.push({ name: a.title, url: a.url });
        crumbs.push({ name: seoR?.breadcrumbTitle || row.title, url: row.path });
      }
      const lang = pageLocale(row.locale, row.path, site.locale);
      // Listings a page shows are its dependencies; its own type covers titles of parents and translations,
      // and makes a copy stored by a render that raced with this page's own update stale.
      deps.add(`type:${row.type}`);
      if (st.discussion.enabled && !preview) {
        const list = rows<CommentRow>('comments');
        const open = commentsOpen(st.discussion, row, clock.now());
        if (open || list.length) single.comments = { open, total: list.length, list: threads(list) };
      }
      sp = {
        kind: route.isFront ? 'home' : 'single',
        path,
        page: 1,
        pages: 1,
        name: row.title,
        template: route.isFront ? 'home' : 'single',
        postType: row.type,
        row: seoR,
        fallbackDescription: route.isFront
          ? single.excerpt || tagline || `${site.name}.`
          : single.excerpt || `${row.title} – ${site.name}`,
        image: imageOf(row),
        lang,
        publishedAt: row.publishedAt,
        modifiedAt: row.updatedAt,
        breadcrumbs: crumbs,
        translations: rows<{ id: number; locale: string | null; path: string }>('translations').map((t) => ({
          locale: pageLocale(t.locale, t.path, site.locale),
          path: t.id === frontId ? '/' : t.path,
        })),
        article: {
          author: single.author
            ? { name: single.author.name, url: single.author.url, description: row.authorBio }
            : null,
          section: primary?.name ?? null,
          tags: terms.filter((t) => t.taxonomy !== 'category').map((t) => t.name),
          wordCount: row.wordCount,
        },
        faq: struct.faq,
        videos: struct.videos,
      };
      if (route.isFront) {
        // A static front page is still the site's home: page-like schema unless the editor chose one.
        sp.kind = 'single';
        sp.template = 'home';
      }
      break;
    }
    case 'home': {
      deps.add('type:post');
      const list = rows<CardRow>('list').map(card);
      const pg = paging(rowCount('count'), route.isFront ? '/' : listPath);
      ctx = { kind: 'home', posts: list, paging: pg, isFront: route.isFront, title: route.title };
      sp = {
        kind: 'home',
        path,
        page,
        pages: pg.totalPages,
        name: route.title,
        template: route.isFront ? 'home' : 'archive',
        row: seoRow(),
        fallbackDescription: fallbackDescription(ctx, site.name, tagline, page),
        image: null,
        lang: site.locale,
        breadcrumbs: route.isFront ? [home] : [home, { name: route.title, url: listPath }],
        items: listing(list),
      };
      break;
    }
    case 'term': {
      deps.add(`term:${route.term.id}`);
      const list = rows<CardRow>('list').map(card);
      ctx = {
        kind: 'archive',
        archive: {
          by: 'term',
          title: route.term.name,
          description: route.term.description ?? '',
          termId: route.term.id,
        },
        posts: list,
        paging: paging(route.term.postCount, listPath),
      };
      sp = {
        kind: 'archive',
        path,
        page,
        pages: ctx.paging.totalPages,
        name: route.term.name,
        template: 'archive',
        taxonomy: route.term.taxonomy,
        row: seoRow(),
        fallbackDescription: fallbackDescription(ctx, site.name, tagline, page),
        image: null,
        lang: site.locale,
        breadcrumbs: [home, { name: route.term.name, url: listPath }],
        items: listing(list),
      };
      break;
    }
    case 'type': {
      deps.add(`type:${route.type}`);
      const list = rows<CardRow>('list').map(card);
      ctx = {
        kind: 'archive',
        archive: { by: 'type', title: route.label, description: '', type: route.type },
        posts: list,
        paging: paging(rowCount('count'), listPath),
      };
      sp = {
        kind: 'archive',
        path,
        page,
        pages: ctx.paging.totalPages,
        name: route.label,
        template: 'archive',
        postType: route.type,
        fallbackDescription: fallbackDescription(ctx, site.name, tagline, page),
        image: null,
        lang: site.locale,
        breadcrumbs: [home, { name: route.label, url: listPath }],
        items: listing(list),
      };
      break;
    }
    case 'author': {
      deps.add('type:post');
      const a = authorRow!;
      ctx = {
        kind: 'archive',
        archive: { by: 'author', title: a.name, description: a.bio ?? '' },
        posts: rows<CardRow>('list').map(card),
        paging: paging(rowCount('count'), listPath),
      };
      sp = {
        kind: 'author',
        path,
        page,
        pages: ctx.paging.totalPages,
        name: a.name,
        template: 'archive',
        fallbackDescription: fallbackDescription(ctx, site.name, tagline, page),
        image: null,
        lang: site.locale,
        breadcrumbs: [home, { name: a.name, url: listPath }],
        person: { name: a.name, url: origin + listPath, description: a.bio },
      };
      break;
    }
    case 'search': {
      storable = false;
      const sq = query ?? { q: '', type: null, page: 1 };
      const found = sq.q ? rowCount('count') : 0;
      const base = { q: sq.q, type: searchType };
      const totalPages = Math.max(1, Math.ceil(Math.min(found, SEARCH_CAP) / SEARCH_LIMIT));
      ctx = {
        kind: 'search',
        query: sq.q,
        posts: rows<CardRow>('list').map(card),
        paging: {
          page: sq.page,
          totalPages,
          base: '/search',
          query: searchQueryString(base),
        },
        type: searchType,
        filters:
          sq.q && searchable.length > 1
            ? [
                {
                  label: 'All',
                  url: `/search?${searchQueryString({ q: sq.q, type: null })}`,
                  current: !searchType,
                },
                ...searchable.map((t) => ({
                  label: t.label,
                  url: `/search?${searchQueryString({ q: sq.q, type: t.name })}`,
                  current: t.name === searchType,
                })),
              ]
            : [],
        total: sq.q ? found : undefined,
        totalCapped: found >= SEARCH_CAP,
      };
      sp = {
        kind: 'search',
        path,
        page: sq.page,
        pages: totalPages,
        name: 'Search',
        template: 'search',
        query: sq.q,
        fallbackDescription: `Search ${site.name}.`,
        image: null,
        lang: site.locale,
        breadcrumbs: [home, { name: 'Search', url: '/search' }],
      };
      break;
    }
    default:
      return notFound();
  }

  // Empty listing pages beyond the last page are 404s.
  if ((ctx.kind === 'home' || ctx.kind === 'archive') && page > ctx.paging.totalPages) return notFound();

  return finish(ctx, { head: buildHead(seoSite(), sp), storable, status: 200 });

  function seoSite(): SeoSite {
    return {
      origin,
      name: site.name,
      tagline,
      locale: site.locale,
      seo: st.seo,
      logo: st.logoImage,
      socialImage: st.socialImage,
      sameAs: st.theme.site.identity.social.map((x) => x.url).filter((u) => /^https:\/\//.test(u)),
      mediaBase: base,
    };
  }

  function imageOf(r: CardRow): LdImage | null {
    return shareImage({ key: r.mKey, w: r.mW, h: r.mH, alt: r.mAlt, variants: r.mVariants }, base);
  }

  function notFound(): RenderResult | Promise<RenderResult> {
    const head = buildHead(seoSite(), {
      kind: '404',
      path,
      page: 1,
      pages: 1,
      name: '',
      template: 'notFound',
      fallbackDescription: '',
      image: null,
      lang: site.locale,
      breadcrumbs: [],
    });
    return finish({ kind: '404' }, { head, storable: false, status: 404 });
  }

  async function finish(
    ctx: PageContext,
    o: { head: HeadInfo; storable: boolean; status: 200 | 404 },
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
      head: o.head,
      inlineCss: css,
      speculation: spec,
      code: st.codeHtml,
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
      csp: st.codeHtml ? openCsp(env) : cspFor(env, cssHash, specHash),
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
  for (const m of html.matchAll(/<h([2-4]) id="([^"]+)"[^>]*>(.*?)<\/h\1>/g)) {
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

/** Approved comments, oldest first, replies under the comment they answer (one level). */
function threads(list: CommentRow[]): CommentView[] {
  const top: CommentView[] = [];
  const byId = new Map<number, CommentView>();
  for (const c of list) {
    const v: CommentView = {
      id: c.id,
      author: c.author,
      url: c.url,
      staff: c.userId !== null,
      text: c.body,
      createdAt: c.createdAt,
      replies: [],
    };
    const parent = c.parentId ? byId.get(c.parentId) : undefined;
    (parent ? parent.replies : top).push(v);
    // A reply to a reply joins the same thread.
    byId.set(c.id, parent ?? v);
  }
  return top;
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
