/**
 * Non-HTML public documents: sitemaps, robots.txt, llms.txt and the IndexNow key file. They go
 * through the same pipeline as pages (edge cache → R2 → render, stamped with gen + listing deps), so
 * a crawler fetching /sitemap.xml costs no D1 reads until something it lists changes.
 */

import { versionStore } from '../core/version-store';
import { DepTracker, type PageStamp, parseVersionsRow, type SiteVersions } from '../core/versions';
import { type FeedRow, feedDal } from '../db/dal/feeds';
import type { D1Handle } from '../db/dal/model';
import { publicDal } from '../db/dal/public';
import { SITEMAP_CHUNK, type SitemapPostRow, sitemapDal } from '../db/dal/seo';
import type { Env } from '../env';
import { mediaBase } from '../lib/media-url';
import {
  absolutizeHtml,
  FEED_TYPES,
  type FeedFormat,
  type FeedItem,
  feedPath,
  parseFeedPath,
  renderFeed,
} from '../public/feeds';
import { INERT_CSP, strongEtag } from '../public/http';
import { contentHandles, type RenderResult, type RenderSite } from '../public/render';
import { loadSiteTheme, type SiteTheme } from '../public/theme-data';
import { absolute } from './head';
import {
  absoluteLoc,
  parseSitemapPath,
  type SitemapFile,
  type SitemapRef,
  type SitemapUrl,
  sitemapIndexXml,
  sitemapPath,
  urlsetXml,
} from './sitemap';

const DOC_CSP = INERT_CSP;
const LLMS_PER_TYPE = 50;

export function isDocumentPath(path: string): boolean {
  return (
    path === '/robots.txt' ||
    path === '/llms.txt' ||
    path === '/ads.txt' ||
    /^\/[a-f0-9]{32}\.txt$/.test(path) ||
    parseSitemapPath(path) !== null ||
    parseFeedPath(path) !== null
  );
}

/** Stored copies of documents live beside, not inside, the page tree. */
export const docKey = (siteId: number, path: string) => `sites/${siteId}/docs${path}`;

/** Types and taxonomies that belong in sitemaps / llms.txt. */
export function sitemapTypes(st: SiteTheme): string[] {
  return st.types
    .filter((t) => t.public && t.name !== 'attachment' && !st.seo.types[t.name]?.noindex)
    .map((t) => t.name);
}
export function sitemapTaxonomies(st: SiteTheme): string[] {
  return st.taxonomies.filter((t) => t.public && !st.seo.taxonomies[t.name]?.noindex).map((t) => t.name);
}

export async function renderDocument(
  env: Env,
  site: RenderSite,
  origin: string,
  path: string,
): Promise<RenderResult> {
  const { db, control } = contentHandles(env, site.shard);
  const q = publicDal(db, site.id);
  const versionsRow = await q.versions(control).first<{ cv: number; lv: string; gen: number; cfg: number }>();
  if (!versionsRow) throw new Error('site vanished');
  const dbv: SiteVersions = versionStore.observe(site.id, parseVersionsRow(versionsRow));
  const st = await loadSiteTheme(db, site, dbv.gen, env);
  const deps = new DepTracker();
  const stamp = (): PageStamp => ({ cv: dbv.cv, gen: dbv.gen, deps: deps.stamp(dbv, ['post']) });
  const sm = sitemapDal(db, site.id);
  const seo = st.seo;

  const done = async (body: string | null, contentType: string): Promise<RenderResult> => {
    const status = body === null ? 404 : 200;
    const text = body ?? 'Not found\n';
    return {
      kind: 'page',
      status,
      html: text,
      etag: await strongEtag(text),
      csp: DOC_CSP,
      contentType: body === null ? 'text/plain; charset=utf-8' : contentType,
      stamp: stamp(),
      storable: status === 200,
    };
  };
  const TEXT = 'text/plain; charset=utf-8';
  const XML = 'application/xml; charset=utf-8';

  // ── robots.txt ──
  if (path === '/robots.txt') {
    const lines = ['User-agent: *', 'Allow: /', 'Disallow: /search', 'Disallow: /_mp/'];
    if (seo.robotsTxt.trim()) lines.push('', seo.robotsTxt.trim());
    if (seo.sitemap.enabled) lines.push('', `Sitemap: ${origin}/sitemap.xml`);
    return done(`${lines.join('\n')}\n`, TEXT);
  }

  // ── ads.txt ──
  if (path === '/ads.txt') {
    const own = st.code.adsTxt.trim();
    // Google's own line (its certification authority id is the same for every publisher).
    const auto = st.code.adsense
      ? `google.com, ${st.code.adsense.replace(/^ca-/, '')}, DIRECT, f08c47fec0942fa0`
      : '';
    return done(own || auto ? `${own || auto}\n` : null, TEXT);
  }

  // ── IndexNow key file ──
  if (/^\/[a-f0-9]{32}\.txt$/.test(path)) {
    const key = seo.indexNow.enabled ? seo.indexNow.key : null;
    return done(key && path === `/${key}.txt` ? key : null, TEXT);
  }

  // ── llms.txt ──
  if (path === '/llms.txt') {
    if (!seo.llms.enabled) return done(null, TEXT);
    const types = sitemapTypes(st);
    const stmts = types.map((t) => sm.llmsEntries(t, origin, LLMS_PER_TYPE));
    for (const t of types) deps.add(`type:${t}`);
    const res = stmts.length ? await db.batch(stmts) : [];
    const summary = seo.llms.summary || st.theme.site.identity.tagline;
    let out = `# ${oneLine(site.name)}\n\n`;
    if (summary) out += `> ${oneLine(summary)}\n\n`;
    out += `Site: ${origin}/\n`;
    types.forEach((t, i) => {
      const rows = (res[i]?.results ?? []) as Array<{ title: string; path: string; summary: string | null }>;
      if (!rows.length) return;
      const label = st.types.find((x) => x.name === t)?.label ?? t;
      out += `\n## ${oneLine(label)}\n\n`;
      for (const r of rows) {
        const desc = r.summary ? oneLine(r.summary).slice(0, 200) : '';
        out += `- [${mdText(r.title || r.path)}](${absoluteLoc(origin, r.path)})${desc ? `: ${desc}` : ''}\n`;
      }
    });
    return done(out, 'text/markdown; charset=utf-8');
  }

  // ── feeds ──
  const feed = parseFeedPath(path);
  if (feed) {
    const body = seo.feeds.enabled
      ? await feedBody(db, site, st, origin, feed.base, feed.format, deps, env)
      : null;
    return done(body, FEED_TYPES[feed.format]);
  }

  // ── sitemaps ──
  const file = parseSitemapPath(path);
  if (!file || !seo.sitemap.enabled || path === '/sitemap_index.xml') return done(null, XML);
  const types = sitemapTypes(st);
  const taxes = sitemapTaxonomies(st);
  const frontId = st.reading.front === 'page' ? st.reading.frontPageId : null;
  // A front page that lists posts goes in the first page sitemap (or the post one if pages are noindex).
  const homeType = frontId || !types.includes('post') ? null : types.includes('page') ? 'page' : 'post';
  const loc = (p: string) => absoluteLoc(origin, p);
  const base = mediaBase(env);

  if (file.kind === 'index') {
    const stmts: D1PreparedStatement[] = [
      ...types.map((t) => sm.postChunks(t, origin)),
      ...taxes.map((t) => sm.termCount(t, origin)),
    ];
    for (const t of types) deps.add(`type:${t}`);
    for (const t of taxes) {
      deps.add(`tax:${t}`);
      for (const ot of objectTypes(st, t)) deps.add(`type:${ot}`);
    }
    const res = stmts.length ? await db.batch(stmts) : [];
    const refs: SitemapRef[] = [];
    types.forEach((t, i) => {
      const chunks = (res[i]?.results ?? []) as Array<{ chunk: number; n: number; lastmod: number | null }>;
      // A front page listing posts is listed with the pages (first page sitemap), even with no pages.
      if (!chunks.length && t === homeType) chunks.push({ chunk: 1, n: 0, lastmod: null });
      for (const c of chunks)
        refs.push({ loc: loc(sitemapPath({ kind: 'type', name: t, chunk: c.chunk })), lastmod: c.lastmod });
    });
    taxes.forEach((t, j) => {
      const n = ((res[types.length + j]?.results[0] as { n: number } | undefined)?.n ?? 0) as number;
      for (let c = 1; c <= Math.ceil(n / SITEMAP_CHUNK); c++)
        refs.push({ loc: loc(sitemapPath({ kind: 'tax', name: t, chunk: c })) });
    });
    if (!seo.authors.noindex && types.includes('post'))
      refs.push({ loc: loc(sitemapPath({ kind: 'authors' })) });
    return done(sitemapIndexXml(refs), XML);
  }

  if (file.kind === 'type') {
    if (!types.includes(file.name)) return done(null, XML);
    deps.add(`type:${file.name}`);
    const homeHere = file.name === homeType && file.chunk === 1;
    const stmts = [sm.postChunk(file.name, origin, file.chunk)];
    if (homeHere) {
      deps.add('type:post');
      stmts.push(sm.lastModified('post'));
    }
    const [rowsR, homeR] = await db.batch(stmts);
    const rows = (rowsR?.results ?? []) as unknown as SitemapPostRow[];
    const urls: SitemapUrl[] = [];
    if (homeHere)
      urls.push({ loc: `${origin}/`, lastmod: (homeR?.results[0] as { lastmod: number | null })?.lastmod });
    for (const r of rows) {
      const images: string[] = [];
      if (r.mKey) images.push(absolute(origin, base + r.mKey));
      if (r.struct) {
        try {
          const s = JSON.parse(r.struct) as { images?: Array<{ src: string }> };
          for (const im of s.images ?? []) images.push(absoluteLoc(origin, im.src));
        } catch {
          /* ignore a bad row */
        }
      }
      urls.push({ loc: r.id === frontId ? `${origin}/` : loc(r.path), lastmod: r.updatedAt, images });
    }
    if (!urls.length) return done(null, XML);
    return done(urlsetXml(urls, seo.sitemap.images), XML);
  }

  if (file.kind === 'tax') {
    if (!taxes.includes(file.name)) return done(null, XML);
    deps.add(`tax:${file.name}`);
    for (const ot of objectTypes(st, file.name)) deps.add(`type:${ot}`);
    const { results } = await sm
      .termChunk(file.name, origin, file.chunk)
      .all<{ path: string; lastmod: number | null }>();
    if (!results.length) return done(null, XML);
    return done(
      urlsetXml(
        results.map((r) => ({ loc: loc(r.path), lastmod: r.lastmod })),
        false,
      ),
      XML,
    );
  }

  // authors
  if (seo.authors.noindex || !types.includes('post')) return done(null, XML);
  deps.add('type:post');
  const { results } = await sm.authors().all<{ slug: string; lastmod: number | null }>();
  if (!results.length) return done(null, XML);
  return done(
    urlsetXml(
      results.map((r) => ({ loc: loc(`/author/${r.slug}`), lastmod: r.lastmod })),
      false,
    ),
    XML,
  );
}

/** One feed: resolve what `base` names (site, term, author, post-type archive), then load and build. */
async function feedBody(
  db: D1Handle,
  site: RenderSite,
  st: SiteTheme,
  origin: string,
  base: string,
  format: FeedFormat,
  deps: DepTracker,
  env: Env,
): Promise<string | null> {
  const { items: limit, fullText } = st.seo.feeds;
  const f = feedDal(db, site.id);
  const q = publicDal(db, site.id);
  const tagline = st.theme.site.identity.tagline;
  let title = site.name;
  let description = tagline;
  let rows: FeedRow[];
  const publicType = (t: string) => st.types.some((x) => x.name === t && x.public);

  if (base === '') {
    if (!publicType('post')) return null;
    deps.add('type:post');
    rows = (await f.byType('post', limit, fullText).all<FeedRow>()).results;
  } else if (base.startsWith('/author/')) {
    const author = await q
      .authorBySlug(base.slice('/author/'.length))
      .first<{ userId: number; name: string; bio: string | null }>();
    if (!author || !publicType('post')) return null;
    deps.add('type:post');
    title = `${site.name} » ${author.name}`;
    description = author.bio ?? '';
    rows = (await f.byAuthor(author.userId, limit, fullText).all<FeedRow>()).results;
  } else {
    const type = st.types.find(
      (t) => t.base && `/${t.base}` === base && t.hasArchive && t.public && t.name !== 'page',
    );
    if (type) {
      deps.add(`type:${type.name}`);
      title = `${site.name} » ${type.label}`;
      rows = (await f.byType(type.name, limit, fullText).all<FeedRow>()).results;
    } else {
      const term = await q
        .termByPath(base)
        .first<{ id: number; taxonomy: string; name: string; description: string | null }>();
      if (!term || !st.taxonomies.some((t) => t.name === term.taxonomy && t.public)) return null;
      deps.add(`term:${term.id}`);
      deps.add(`tax:${term.taxonomy}`);
      title = `${site.name} » ${term.name}`;
      description = term.description ?? '';
      rows = (await f.byTerm(term.id, limit, fullText).all<FeedRow>()).results;
    }
  }

  const media = mediaBase(env);
  const items: FeedItem[] = rows.map((r) => {
    let categories: string[] = [];
    try {
      categories = r.terms ? (JSON.parse(r.terms) as string[]).filter(Boolean) : [];
    } catch {
      categories = [];
    }
    const summary = oneLine(r.excerpt || r.lead || '').slice(0, 300);
    return {
      id: r.id,
      title: r.title,
      url: absoluteLoc(origin, r.path),
      summary,
      html: fullText && r.html ? absolutizeHtml(r.html, origin) : null,
      published: r.publishedAt,
      updated: r.updatedAt,
      author: r.authorName
        ? { name: r.authorName, url: r.authorSlug ? `${origin}/author/${r.authorSlug}` : null }
        : null,
      categories,
      image: r.mKey ? absolute(origin, media + r.mKey) : null,
    };
  });
  const link = base ? absoluteLoc(origin, base) : `${origin}/`;
  return renderFeed(
    format,
    {
      title,
      description,
      link,
      self: absoluteLoc(origin, feedPath(base, format)),
      lang: site.locale,
      updated:
        items.reduce((m, i) => Math.max(m, i.updated, i.published), 0) || Math.floor(Date.now() / 1000),
      alternates: {
        rss: absoluteLoc(origin, feedPath(base, 'rss')),
        atom: absoluteLoc(origin, feedPath(base, 'atom')),
        json: absoluteLoc(origin, feedPath(base, 'json')),
      },
    },
    items,
  );
}

function objectTypes(st: SiteTheme, taxonomy: string): string[] {
  return st.taxonomies.find((t) => t.name === taxonomy)?.objectTypes ?? ['post'];
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
/** Markdown link text: brackets escaped so a title can't break the list. */
const mdText = (s: string) => oneLine(s).replace(/([[\]\\])/g, '\\$1');

export type { SitemapFile };
