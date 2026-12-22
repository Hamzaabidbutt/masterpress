/**
 * MCP tools. Each one is a thin client of the admin API, called in-process as the user who approved the
 * connection: the same role checks, validation, audit log and publish pipeline as the editor. Inputs are
 * validated here first (integer ids only, so no path can be smuggled into a route).
 */
import { walkContent } from '@masterpress/shared/blocks';
import { analyzeContent, renderTitle } from '@masterpress/shared/seo';
import * as z from 'zod';
import { ApiError, def, read, site, type ToolDef } from './kit';
import { type ContentFormat, contentFromInput, docToMarkdown } from './markdown';
import { CONTENT_TOOLS, SITE_TOOLS } from './site-tools';

const postId = z.number().int().positive().describe('Post id');
const format = z
  .enum(['markdown', 'html', 'json'])
  .default('markdown')
  .describe('markdown (default), html, or json (the editor document, lossless)');
const isoDate = z.iso
  .datetime({ offset: true })
  .describe('ISO 8601 date-time with a time zone, e.g. 2026-05-01T09:00:00Z');
const toEpoch = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const fromEpoch = (s: number | null | undefined) => (s ? new Date(s * 1000).toISOString() : null);

const SeoArgs = z
  .object({
    title: z
      .string()
      .max(300)
      .optional()
      .describe('SEO title template; %title%, %sep% and %sitename% expand'),
    description: z.string().max(500).optional().describe('Meta description (aim for 120–155 characters)'),
    focusKeyword: z.string().max(100).optional().describe('Focus keyphrase for the SEO analysis'),
    canonical: z.url().max(2048).optional().describe('Canonical URL, when the content lives elsewhere'),
    noindex: z.boolean().optional().describe('Hide this page from search engines'),
  })
  .describe('SEO fields. Omitted fields keep their current value.');
type SeoArgs = z.infer<typeof SeoArgs>;

const SaveStatus = z
  .enum(['draft', 'pending', 'published', 'scheduled', 'private'])
  .describe('draft, pending (for review), published, scheduled (needs scheduledFor) or private');

interface PostRecord {
  id: number;
  type: string;
  status: string;
  slug: string;
  path: string | null;
  title: string;
  excerpt: string | null;
  content: unknown;
  wordCount: number;
  authorId: number;
  featuredMediaId: number | null;
  parentId: number | null;
  menuOrder: number;
  commentStatus: 'open' | 'closed';
  locale: string | null;
  publishedAt: number | null;
  scheduledFor: number | null;
  updatedAt: number;
}
interface PostGet {
  post: PostRecord;
  termIds: number[];
  meta: Record<string, string>;
  seo: Record<string, unknown> | null;
  can: { edit: boolean; publish: boolean; delete: boolean };
}
interface Snippet {
  siteName: string;
  locale: string;
  tagline: string;
  host: string | null;
  separator: string;
  titles: { single: string };
  types: Record<string, { title: string | null; noindex: boolean }>;
}

function renderContent(doc: unknown, fmt: ContentFormat): unknown {
  if (fmt === 'json') return doc;
  if (fmt === 'html') return walkContent(doc, { roundTrip: true }).html;
  return docToMarkdown(doc);
}

function presentPost(g: PostGet, fmt: ContentFormat, host: string | null) {
  const p = g.post;
  return {
    id: p.id,
    type: p.type,
    status: p.status,
    title: p.title,
    slug: p.slug,
    url: p.path && host ? `https://${host}${p.path}` : null,
    path: p.path,
    excerpt: p.excerpt,
    termIds: g.termIds,
    featuredMediaId: p.featuredMediaId,
    parentId: p.parentId,
    locale: p.locale,
    commentStatus: p.commentStatus,
    menuOrder: p.menuOrder,
    authorId: p.authorId,
    wordCount: p.wordCount,
    publishedAt: fromEpoch(p.publishedAt),
    scheduledFor: fromEpoch(p.scheduledFor),
    updatedAt: fromEpoch(p.updatedAt),
    seo: g.seo
      ? {
          title: g.seo.title ?? null,
          description: g.seo.description ?? null,
          focusKeyword: (g.seo.focusKeywords as string[] | undefined)?.[0] ?? null,
          canonical: g.seo.canonical ?? null,
          noindex: (g.seo.robots as { index?: boolean } | undefined)?.index === false,
        }
      : null,
    meta: g.meta,
    canEdit: g.can.edit,
    canPublish: g.can.publish,
    format: fmt,
    content: renderContent(p.content, fmt),
  };
}

function seoAnalysis(
  doc: unknown,
  snippet: Snippet,
  post: { type: string; title: string; slug: string },
  seo: {
    title?: string;
    description?: string;
    keyword: string;
  },
) {
  const w = walkContent(doc, { siteHosts: snippet.host ? [snippet.host] : [] });
  const tpl = seo.title || snippet.types[post.type]?.title || snippet.titles.single;
  const title = renderTitle(tpl, {
    title: post.title,
    sitename: snippet.siteName,
    tagline: snippet.tagline,
    sep: snippet.separator,
    page: 1,
  });
  const a = analyzeContent({
    keyword: seo.keyword,
    title,
    description: seo.description ?? '',
    slug: post.slug,
    text: w.text,
    headings: w.headings,
    links: w.links,
    images: w.images,
    wordCount: w.wordCount,
    lang: snippet.locale,
  });
  return { ...a, title, wordCount: w.wordCount };
}

/** Merges tool SEO arguments into the stored SEO record (which the API replaces as a whole). */
function mergeSeo(existing: Record<string, unknown> | null, s: SeoArgs): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(existing ?? {})) if (v !== undefined && v !== null) out[k] = v;
  if (s.title !== undefined) out.title = s.title || undefined;
  if (s.description !== undefined) out.description = s.description || undefined;
  if (s.focusKeyword !== undefined) out.focusKeywords = s.focusKeyword ? [s.focusKeyword] : undefined;
  if (s.canonical !== undefined) out.canonical = s.canonical || undefined;
  if (s.noindex !== undefined)
    out.robots = { ...((out.robots as object | undefined) ?? { follow: true }), index: !s.noindex };
  return out;
}

export const TOOLS: ToolDef[] = [
  def({
    name: 'list_sites',
    title: 'List sites',
    description:
      'Lists the sites you can work on, with your role on each. Start here: every other tool takes a site id.',
    scope: 'content:read',
    annotations: read,
    input: z.object({}),
    async run(api) {
      const me = await api<{
        user: { displayName: string };
        sites: { id: number; name: string; handle: string; role: string }[];
      }>('GET', '/auth/me');
      return { user: me.user.displayName, sites: me.sites };
    },
  }),
  def({
    name: 'describe_site',
    title: 'Describe a site',
    description:
      'Shows a site’s address, language, content types and taxonomies (categories, tags…), and its title template. Call before creating content so you use real type and taxonomy names.',
    scope: 'content:read',
    annotations: read,
    input: z.object({ site }),
    async run(api, { site }) {
      const [snippet, types, taxes] = await Promise.all([
        api<Snippet>('GET', '/seo/snippet', { site }),
        api<{ types: { name: string; label: string; hierarchical: boolean; rewriteBase: string }[] }>(
          'GET',
          '/types',
          {
            site,
          },
        ),
        api<{
          taxonomies: {
            name: string;
            label: string;
            hierarchical: boolean;
            objectTypes: string[] | string;
          }[];
        }>('GET', '/taxonomies', { site }),
      ]);
      return {
        name: snippet.siteName,
        tagline: snippet.tagline,
        url: snippet.host ? `https://${snippet.host}` : null,
        locale: snippet.locale,
        titleTemplate: snippet.titles.single,
        titleSeparator: snippet.separator,
        types: types.types.map((t) => ({ name: t.name, label: t.label, hierarchical: !!t.hierarchical })),
        taxonomies: taxes.taxonomies.map((t) => ({
          name: t.name,
          label: t.label,
          hierarchical: !!t.hierarchical,
          appliesTo:
            typeof t.objectTypes === 'string' ? (JSON.parse(t.objectTypes) as string[]) : t.objectTypes,
        })),
      };
    },
  }),
  def({
    name: 'list_posts',
    title: 'List posts',
    description:
      'Lists posts or pages, newest change first, without their content. Filter by type, status or a search phrase; page with the returned cursor.',
    scope: 'content:read',
    annotations: read,
    input: z.object({
      site,
      type: z
        .string()
        .regex(/^[a-z][a-z0-9_]{0,31}$/)
        .default('post')
        .describe('Content type: post, page, or a custom type'),
      status: z.enum(['draft', 'pending', 'scheduled', 'published', 'private', 'trash']).optional(),
      search: z.string().max(100).optional().describe('Words to find in titles and content'),
      limit: z.number().int().min(1).max(100).default(20),
      cursor: z
        .string()
        .regex(/^\d{1,12}:\d{1,15}$/)
        .optional()
        .describe('nextCursor from the previous page'),
    }),
    async run(api, a) {
      const r = await api<{
        posts: (Omit<PostRecord, 'content'> & { wordCount: number })[];
        nextCursor: string | null;
      }>('GET', '/posts', {
        site: a.site,
        query: { type: a.type, status: a.status, q: a.search, limit: a.limit, cursor: a.cursor },
      });
      return {
        posts: r.posts.map((p) => ({
          id: p.id,
          title: p.title,
          status: p.status,
          path: p.path,
          wordCount: p.wordCount,
          publishedAt: fromEpoch(p.publishedAt),
          updatedAt: fromEpoch(p.updatedAt),
        })),
        nextCursor: r.nextCursor,
      };
    },
  }),
  def({
    name: 'get_post',
    title: 'Read a post',
    description:
      'Reads one post or page with its content, SEO fields, term ids and URL. Content comes as Markdown unless you ask for html or json.',
    scope: 'content:read',
    annotations: read,
    input: z.object({ site, id: postId, format }),
    async run(api, a) {
      const [g, s] = await Promise.all([
        api<PostGet>('GET', `/posts/${a.id}`, { site: a.site }),
        api<Snippet>('GET', '/seo/snippet', { site: a.site }),
      ]);
      return presentPost(g, a.format, s.host);
    },
  }),
  def({
    name: 'list_terms',
    title: 'List terms',
    description:
      'Lists the terms of a taxonomy (for example category or post_tag), with ids to use in termIds.',
    scope: 'content:read',
    annotations: read,
    input: z.object({
      site,
      taxonomy: z
        .string()
        .regex(/^[a-z][a-z0-9_]{0,19}$/)
        .describe('Taxonomy name, from describe_site'),
      search: z.string().max(100).optional(),
    }),
    async run(api, a) {
      const r = await api<{
        terms: { id: number; name: string; slug: string; parentId: number | null; count?: number }[];
      }>('GET', '/terms', { site: a.site, query: { taxonomy: a.taxonomy, q: a.search } });
      return {
        terms: r.terms.map((t) => ({
          id: t.id,
          name: t.name,
          slug: t.slug,
          parentId: t.parentId ?? null,
          count: t.count,
        })),
      };
    },
  }),
  def({
    name: 'analyze_seo',
    title: 'Analyze a post’s SEO',
    description:
      'Runs the editor’s SEO and readability analysis on a saved post: scores out of 100 and each check with advice. Pass a keyword to override the post’s focus keyphrase.',
    scope: 'content:read',
    annotations: read,
    input: z.object({ site, id: postId, keyword: z.string().max(100).optional() }),
    async run(api, a) {
      const [g, s] = await Promise.all([
        api<PostGet>('GET', `/posts/${a.id}`, { site: a.site }),
        api<Snippet>('GET', '/seo/snippet', { site: a.site }),
      ]);
      const keyword = a.keyword ?? (g.seo?.focusKeywords as string[] | undefined)?.[0] ?? '';
      const r = seoAnalysis(g.post.content, s, g.post, {
        title: g.seo?.title as string | undefined,
        description: (g.seo?.description as string | undefined) ?? g.post.excerpt ?? '',
        keyword,
      });
      return {
        keyword: keyword || null,
        seoScore: r.score,
        readabilityScore: r.readability,
        fleschReadingEase: r.flesch,
        renderedTitle: r.title,
        wordCount: r.wordCount,
        checks: r.checks.map((c) => ({ group: c.group, status: c.status, message: c.message })),
      };
    },
  }),
  def({
    name: 'list_redirects',
    title: 'List redirects',
    description: 'Lists the site’s redirects, 50 per page. Search matches the source or target.',
    scope: 'content:read',
    annotations: read,
    input: z.object({
      site,
      search: z.string().max(200).optional(),
      page: z.number().int().min(1).max(10_000).default(1),
    }),
    async run(api, a) {
      return api('GET', '/redirects', { site: a.site, query: { q: a.search, page: a.page } });
    },
  }),
  def({
    name: 'list_not_found',
    title: 'List 404s',
    description:
      'Lists addresses visitors asked for that did not exist (404s), by hits or most recent. Good candidates for redirects.',
    scope: 'content:read',
    annotations: read,
    input: z.object({
      site,
      order: z.enum(['hits', 'recent']).default('hits'),
      page: z.number().int().min(1).max(10_000).default(1),
    }),
    async run(api, a) {
      return api('GET', '/seo/404s', { site: a.site, query: { order: a.order, page: a.page } });
    },
  }),
  def({
    name: 'list_media',
    title: 'List media',
    description:
      'Lists the media library (newest first) with URLs, sizes and alt text. Use an image’s id as featuredMediaId.',
    scope: 'content:read',
    annotations: read,
    input: z.object({
      site,
      kind: z.enum(['image', 'video', 'audio', 'file']).optional(),
      search: z.string().max(100).optional(),
      limit: z.number().int().min(1).max(100).default(20),
      cursor: z
        .string()
        .regex(/^\d{1,12}:\d{1,15}$/)
        .optional(),
    }),
    async run(api, a) {
      const r = await api<{ media: Record<string, unknown>[]; nextCursor: string | null }>('GET', '/media', {
        site: a.site,
        query: { kind: a.kind, q: a.search, limit: a.limit, cursor: a.cursor },
      });
      return {
        media: r.media.map((m) => ({
          id: m.id,
          kind: m.kind,
          filename: m.filename,
          url: m.url,
          alt: m.alt ?? null,
          width: m.width ?? null,
          height: m.height ?? null,
          bytes: m.bytes ?? null,
        })),
        nextCursor: r.nextCursor,
      };
    },
  }),

  // ── writing ──────────────────────────────────────────────────────────────────────────────
  def({
    name: 'create_post',
    title: 'Create a post',
    description:
      'Creates a post or page. Content is Markdown by default. Saved as a draft unless you set status; publishing needs the publish permission on that site.',
    scope: 'content:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    input: z.object({
      site,
      type: z
        .string()
        .regex(/^[a-z][a-z0-9_]{0,31}$/)
        .default('post'),
      title: z.string().min(1).max(500),
      content: z
        .unknown()
        .describe('The body: a Markdown or HTML string, or a document object when format is json'),
      format,
      status: SaveStatus.default('draft'),
      scheduledFor: isoDate.optional().describe('Publication time, when status is scheduled'),
      slug: z.string().max(200).optional(),
      excerpt: z.string().max(2000).optional(),
      termIds: z
        .array(z.number().int().positive())
        .max(200)
        .optional()
        .describe('Category and tag ids, from list_terms'),
      featuredMediaId: z.number().int().positive().optional(),
      parentId: z.number().int().positive().optional().describe('Parent page, for hierarchical types'),
      locale: z
        .string()
        .regex(/^[a-z]{2,3}(-[A-Z]{2})?$/)
        .nullable()
        .optional()
        .describe('Language code when it differs from the site’s (es, pt-BR); its URL gets that prefix'),
      commentStatus: z.enum(['open', 'closed']).optional(),
      menuOrder: z.number().int().optional().describe('Sort order, for pages'),
      publishedAt: isoDate.optional().describe('Backdate a published post'),
      meta: z
        .record(z.string().max(100), z.string().max(65_535))
        .optional()
        .describe('Custom field values by field name'),
      seo: SeoArgs.optional(),
    }),
    async run(api, a) {
      const parsed = contentFromInput(a.format, a.content);
      const body: Record<string, unknown> = {
        type: a.type,
        title: a.title,
        content: parsed.doc,
        status: a.status,
        slug: a.slug,
        excerpt: a.excerpt,
        termIds: a.termIds ?? [],
        featuredMediaId: a.featuredMediaId,
        parentId: a.parentId,
        locale: a.locale,
        commentStatus: a.commentStatus,
        menuOrder: a.menuOrder,
        publishedAt: a.publishedAt ? toEpoch(a.publishedAt) : undefined,
        meta: a.meta,
        scheduledFor: a.scheduledFor ? toEpoch(a.scheduledFor) : undefined,
      };
      if (a.seo) body.seo = mergeSeo(null, a.seo);
      const out = await api<{ post: Record<string, unknown>; warnings: string[] }>('POST', '/posts', {
        site: a.site,
        body,
      });
      return {
        ...savedPost(out.post),
        warnings: [...out.warnings, ...Object.keys(parsed.warnings).map((w) => `dropped:${w}`)],
      };
    },
  }),
  def({
    name: 'update_post',
    title: 'Update a post',
    description:
      'Changes a post or page. Only the fields you pass change; everything else is kept. Fails if someone else saved it after you read it (pass expectedUpdatedAt from get_post to guard).',
    scope: 'content:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    input: z.object({
      site,
      id: postId,
      title: z.string().min(1).max(500).optional(),
      content: z.unknown().optional().describe('New body (replaces the old one), in the given format'),
      format,
      status: SaveStatus.optional(),
      scheduledFor: isoDate.optional(),
      slug: z.string().max(200).optional(),
      excerpt: z.string().max(2000).nullable().optional().describe('null clears it'),
      termIds: z.array(z.number().int().positive()).max(200).optional().describe('Replaces all terms'),
      featuredMediaId: z.number().int().positive().nullable().optional().describe('null removes it'),
      parentId: z.number().int().positive().nullable().optional().describe('Parent page; null = top level'),
      locale: z
        .string()
        .regex(/^[a-z]{2,3}(-[A-Z]{2})?$/)
        .nullable()
        .optional()
        .describe('Language code when it differs from the site’s (es, pt-BR); its URL gets that prefix'),
      commentStatus: z.enum(['open', 'closed']).optional(),
      menuOrder: z.number().int().optional().describe('Sort order, for pages'),
      publishedAt: isoDate.optional().describe('Backdate a published post'),
      meta: z
        .record(z.string().max(100), z.string().max(65_535))
        .optional()
        .describe('Custom field values by field name'),
      seo: SeoArgs.optional(),
      expectedUpdatedAt: isoDate
        .optional()
        .describe('updatedAt from get_post; the update fails if it changed since'),
    }),
    async run(api, a) {
      const g = await api<PostGet>('GET', `/posts/${a.id}`, { site: a.site });
      const p = g.post;
      if (a.expectedUpdatedAt && toEpoch(a.expectedUpdatedAt) !== p.updatedAt)
        throw new ApiError(409, 'This post changed since you read it. Read it again before updating.');
      const parsed = a.content !== undefined ? contentFromInput(a.format, a.content) : null;
      const status = a.status ?? p.status;
      if (status === 'trash') throw new ApiError(409, 'This post is in the trash. Use restore_post first.');
      const body: Record<string, unknown> = {
        title: a.title ?? p.title,
        content: parsed ? parsed.doc : p.content,
        status,
        slug: a.slug,
        excerpt: a.excerpt === undefined ? (p.excerpt ?? undefined) : (a.excerpt ?? undefined),
        termIds: a.termIds ?? g.termIds,
        menuOrder: a.menuOrder ?? p.menuOrder,
        commentStatus: a.commentStatus ?? p.commentStatus,
        parentId: a.parentId,
        locale: a.locale,
        publishedAt: a.publishedAt ? toEpoch(a.publishedAt) : undefined,
        meta: a.meta ? { ...g.meta, ...a.meta } : undefined,
        featuredMediaId: a.featuredMediaId,
        scheduledFor:
          status === 'scheduled'
            ? a.scheduledFor
              ? toEpoch(a.scheduledFor)
              : (p.scheduledFor ?? undefined)
            : undefined,
        baseUpdatedAt: p.updatedAt,
      };
      if (a.seo) body.seo = mergeSeo(g.seo, a.seo);
      const out = await api<{ post: Record<string, unknown>; warnings: string[] }>('PUT', `/posts/${a.id}`, {
        site: a.site,
        body,
      });
      return {
        ...savedPost(out.post),
        warnings: [...out.warnings, ...Object.keys(parsed?.warnings ?? {}).map((w) => `dropped:${w}`)],
      };
    },
  }),
  def({
    name: 'trash_post',
    title: 'Move a post to the trash',
    description:
      'Moves a post or page to the trash: it goes offline at once. restore_post brings it back for 30 days, then it is deleted for good.',
    scope: 'content:write',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    input: z.object({ site, id: postId }),
    async run(api, a) {
      const r = await api<{ post: Record<string, unknown> }>('POST', `/posts/${a.id}/trash`, {
        site: a.site,
      });
      return { trashed: true, id: a.id, status: r.post?.status ?? 'trash' };
    },
  }),
  def({
    name: 'create_term',
    title: 'Create a term',
    description: 'Adds a category, tag or other term. Returns its id for termIds.',
    scope: 'content:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    input: z.object({
      site,
      taxonomy: z.string().regex(/^[a-z][a-z0-9_]{0,19}$/),
      name: z.string().min(1).max(200),
      slug: z.string().max(200).optional(),
      parentId: z.number().int().positive().optional(),
      description: z.string().max(5000).optional(),
    }),
    async run(api, { site, ...term }) {
      const r = await api<{ term: { id: number; slug?: string; path?: string } }>('POST', '/terms', {
        site,
        body: term,
      });
      return { id: r.term.id, name: term.name, slug: r.term.slug ?? null, path: r.term.path ?? null };
    },
  }),
  def({
    name: 'create_redirect',
    title: 'Create a redirect',
    description:
      'Sends visitors (and search engines) from an old path to a new address. 301 is permanent; 410 tells search engines the page is gone for good (no target).',
    scope: 'content:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    input: z.object({
      site,
      source: z.string().min(1).max(1024).describe('Path to redirect, e.g. /old-post/'),
      target: z.string().max(2048).optional().describe('Destination path or full URL (omit for 410)'),
      status: z
        .union([z.literal(301), z.literal(302), z.literal(307), z.literal(308), z.literal(410)])
        .default(301),
      match: z.enum(['exact', 'prefix', 'regex']).default('exact'),
    }),
    async run(api, { site, ...r }) {
      const out = await api<{ redirect: Record<string, unknown> }>('POST', '/redirects', {
        site,
        body: { ...r, target: r.target ?? null, active: true },
      });
      return { redirect: out.redirect };
    },
  }),
  ...CONTENT_TOOLS,
  ...SITE_TOOLS,
];

function savedPost(p: Record<string, unknown>) {
  return {
    id: p.id,
    status: p.status,
    slug: p.slug,
    path: p.path ?? null,
    publishedAt: fromEpoch(p.publishedAt as number | null),
    scheduledFor: fromEpoch(p.scheduledFor as number | null),
    updatedAt: fromEpoch(p.updatedAt as number | null),
  };
}

export const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

let schemas: Map<string, Record<string, unknown>> | null = null;
/** JSON Schemas of the tool inputs, built once per isolate. */
export function inputSchema(t: ToolDef): Record<string, unknown> {
  if (!schemas) {
    schemas = new Map();
    for (const tool of TOOLS) {
      const s = z.toJSONSchema(tool.input, { io: 'input', unrepresentable: 'any' }) as Record<
        string,
        unknown
      >;
      delete s.$schema;
      schemas.set(tool.name, s);
    }
  }
  return schemas.get(t.name)!;
}
