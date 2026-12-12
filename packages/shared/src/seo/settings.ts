/**
 * Site-wide SEO settings (settings key "seo"). Shared by the Worker (head tags, JSON-LD, sitemaps,
 * robots.txt, llms.txt, IndexNow) and the admin UI (forms, SERP preview). Every field has a default,
 * so an empty object is a complete, sensible configuration.
 */
import * as z from 'zod';

export const SEPARATORS = ['–', '-', '|', '·', '•', '»', '/', '~'] as const;

/** Article-like types (get author, dates, headline) and page-like types. */
export const ARTICLE_SCHEMA_TYPES = ['Article', 'BlogPosting', 'NewsArticle', 'TechArticle'] as const;
export const PAGE_SCHEMA_TYPES = ['WebPage', 'AboutPage', 'ContactPage', 'FAQPage', 'ItemPage'] as const;
export const SCHEMA_TYPES = [...ARTICLE_SCHEMA_TYPES, ...PAGE_SCHEMA_TYPES] as const;
export type SchemaType = (typeof SCHEMA_TYPES)[number];
export const isArticleType = (t: string): boolean => (ARTICLE_SCHEMA_TYPES as readonly string[]).includes(t);

/** `%title% %sep% %sitename%`: only known variables, no markup. */
export const TITLE_VARS = ['title', 'sitename', 'tagline', 'sep', 'page', 'query'] as const;
const Template = z
  .string()
  .trim()
  .max(200)
  .refine((s) => !/[<>]/.test(s), 'No markup in title templates')
  .refine(
    (s) => [...s.matchAll(/%([a-z]+)%/g)].every((m) => (TITLE_VARS as readonly string[]).includes(m[1]!)),
    `Unknown variable; use ${TITLE_VARS.map((v) => `%${v}%`).join(', ')}`,
  );

const Name = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
const VerifyToken = z
  .string()
  .trim()
  .max(120)
  .regex(/^[A-Za-z0-9_.:=+/-]*$/, 'Paste only the content value of the verification tag');

const ROBOTS_LINE =
  /^\s*(#.*|(user-agent|allow|disallow|crawl-delay|sitemap|host|clean-param|noindex)\s*:\s*[^\n<>]*)?\s*$/i;

export const DEFAULT_TITLES = {
  home: '%sitename% %sep% %tagline%',
  single: '%title% %sep% %sitename%',
  archive: '%title% %page% %sep% %sitename%',
  search: 'Search results for “%query%” %sep% %sitename%',
  notFound: 'Page not found %sep% %sitename%',
} as const;

export const SeoSettings = z.object({
  separator: z.enum(SEPARATORS).default('–'),
  titles: z
    .object({
      home: Template.default(DEFAULT_TITLES.home),
      single: Template.default(DEFAULT_TITLES.single),
      archive: Template.default(DEFAULT_TITLES.archive),
      search: Template.default(DEFAULT_TITLES.search),
      notFound: Template.default(DEFAULT_TITLES.notFound),
    })
    .default({ ...DEFAULT_TITLES }),
  /** Meta description of the front page when it lists posts (a static front page uses its own). */
  homeDescription: z.string().trim().max(300).default(''),
  /** Per post type: title template, noindex (also leaves the sitemap), default schema type. */
  types: z
    .record(
      Name,
      z.object({
        title: Template.optional(),
        noindex: z.boolean().default(false),
        schemaType: z.enum(SCHEMA_TYPES).optional(),
      }),
    )
    .default({}),
  taxonomies: z.record(Name, z.object({ noindex: z.boolean().default(false) })).default({}),
  authors: z.object({ noindex: z.boolean().default(false) }).default({ noindex: false }),
  /** Who publishes the site (JSON-LD publisher). Name/logo fall back to the site name and logo. */
  entity: z
    .object({
      kind: z.enum(['organization', 'person']).default('organization'),
      name: z.string().trim().max(200).default(''),
    })
    .default({ kind: 'organization', name: '' }),
  social: z
    .object({
      /** Fallback share image when a page has none. */
      imageId: z.number().int().positive().nullable().default(null),
      twitterSite: z
        .string()
        .trim()
        .regex(/^(@[A-Za-z0-9_]{1,15})?$/, 'An X handle like @example')
        .default(''),
    })
    .default({ imageId: null, twitterSite: '' }),
  verification: z
    .object({
      google: VerifyToken.default(''),
      bing: VerifyToken.default(''),
      yandex: VerifyToken.default(''),
      pinterest: VerifyToken.default(''),
    })
    .default({ google: '', bing: '', yandex: '', pinterest: '' }),
  /** Extra robots.txt lines appended after the built-in rules. */
  robotsTxt: z
    .string()
    .max(4000)
    .refine((s) => s.split('\n').every((l) => ROBOTS_LINE.test(l)), 'Only robots.txt directives and comments')
    .default(''),
  sitemap: z
    .object({ enabled: z.boolean().default(true), images: z.boolean().default(true) })
    .default({ enabled: true, images: true }),
  llms: z
    .object({ enabled: z.boolean().default(true), summary: z.string().trim().max(1000).default('') })
    .default({ enabled: true, summary: '' }),
  /** RSS / Atom / JSON feeds for the site, terms, authors and post-type archives. */
  feeds: z
    .object({
      enabled: z.boolean().default(true),
      items: z.number().int().min(1).max(50).default(20),
      /** Full post HTML, or the summary only. */
      fullText: z.boolean().default(true),
    })
    .default({ enabled: true, items: 20, fullText: true }),
  indexNow: z
    .object({
      enabled: z.boolean().default(false),
      /** Generated by the server when IndexNow is first enabled; served at /<key>.txt. */
      key: z
        .string()
        .regex(/^[a-f0-9]{32}$/)
        .nullable()
        .default(null),
    })
    .default({ enabled: false, key: null }),
});
export type SeoSettings = z.infer<typeof SeoSettings>;

/** Never throws: a bad stored value falls back to defaults field by field where possible. */
export function parseSeoSettings(raw: unknown): SeoSettings {
  const r = SeoSettings.safeParse(raw ?? {});
  if (r.success) return r.data;
  const out = SeoSettings.parse({});
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const one = SeoSettings.safeParse({ [k]: v });
      if (one.success && k in out)
        (out as Record<string, unknown>)[k] = (one.data as Record<string, unknown>)[k];
    }
  }
  return out;
}

// ── titles ───────────────────────────────────────────────────────────────────────────────

export interface TitleVars {
  title?: string;
  sitename: string;
  tagline?: string;
  sep: string;
  page?: number;
  pages?: number;
  query?: string;
}

/**
 * Expand a title template. `%page%` becomes "– Page 2 of 5" on later pages and nothing on page 1;
 * empty variables don't leave dangling separators ("Site –" → "Site").
 */
export function renderTitle(tpl: string, v: TitleVars): string {
  const page =
    v.page && v.page > 1
      ? `${v.sep} Page ${v.page}${v.pages && v.pages >= v.page ? ` of ${v.pages}` : ''}`
      : '';
  const vals: Record<string, string> = {
    title: v.title ?? '',
    sitename: v.sitename,
    tagline: v.tagline ?? '',
    sep: '\u0000',
    page: page.replace(v.sep, '\u0000'),
    query: v.query ?? '',
  };
  const expanded = tpl.replace(/%([a-z]+)%/g, (m, k: string) => (k in vals ? vals[k]! : m));
  // Collapse separators that ended up adjacent or at either end, then whitespace.
  const parts = expanded
    .split('\u0000')
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.join(` ${v.sep} `).replace(/\s+/g, ' ').trim() || v.sitename;
}

// ── robots ───────────────────────────────────────────────────────────────────────────────

export interface Robots {
  index?: boolean;
  follow?: boolean;
  maxSnippet?: number;
  maxImagePreview?: 'none' | 'standard' | 'large';
  maxVideoPreview?: number;
  noarchive?: boolean;
}

/**
 * The robots meta content. Indexable pages opt in to large image previews and full snippets (as
 * Google recommends for Discover); per-page directives override.
 */
export function robotsContent(r: Robots | null | undefined, forceNoindex = false): string {
  const index = !forceNoindex && r?.index !== false;
  const out = [index ? 'index' : 'noindex', r?.follow === false ? 'nofollow' : 'follow'];
  if (index) {
    out.push(`max-snippet:${r?.maxSnippet ?? -1}`);
    out.push(`max-image-preview:${r?.maxImagePreview ?? 'large'}`);
    out.push(`max-video-preview:${r?.maxVideoPreview ?? -1}`);
  }
  if (r?.noarchive) out.push('noarchive');
  return out.join(', ');
}
