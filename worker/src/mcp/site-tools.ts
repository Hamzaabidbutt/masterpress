/**
 * MCP tools for everything around the posts: terms, redirects, media and bulk changes (content:write),
 * and the site itself: identity, menus, theme, widgets, code, comments, cache (site:manage). Like the
 * other tools they only call the admin API, which validates, checks the role and writes the audit log.
 */
import type { SiteCode } from '@masterpress/shared/schemas';
import {
  Conditions,
  Customizer,
  FooterData,
  HeaderData,
  HOOKS,
  SidebarData,
  SOCIAL_NETWORKS,
} from '@masterpress/theme-atlas/schema';
import * as z from 'zod';
import { type ApiCall, ApiError, change, def, read, site, type ToolDef } from './kit';
import { contentFromInput } from './markdown';

const id = (what: string) => z.number().int().positive().describe(what);
const name32 = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
const locale = z
  .string()
  .regex(/^[a-z]{2,3}(-[A-Z]{2})?$/)
  .describe('Language code such as en, es or pt-BR');
type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

/** Objects merge key by key; anything else (arrays included) is replaced. */
export function merge(base: unknown, patch: unknown): unknown {
  if (!isObj(base) || !isObj(patch)) return patch;
  const out: Json = { ...base };
  for (const [k, v] of Object.entries(patch))
    if (k !== '__proto__' && v !== undefined) out[k] = merge(base[k], v);
  return out;
}

const RedirectFields = {
  source: z.string().min(1).max(1024).describe('Path to redirect, e.g. /old-post'),
  target: z.string().max(2048).nullable().describe('Destination path or full URL; null for 410'),
  status: z.union([z.literal(301), z.literal(302), z.literal(307), z.literal(308), z.literal(410)]),
  match: z.enum(['exact', 'prefix', 'regex']),
  active: z.boolean(),
  note: z.string().max(300).nullable(),
};
type Redirect = { id: number } & { [K in keyof typeof RedirectFields]: z.infer<(typeof RedirectFields)[K]> };

async function findRedirect(api: ApiCall, s: number, rid: number): Promise<Redirect> {
  return (await api<{ redirect: Redirect }>('GET', `/redirects/${rid}`, { site: s })).redirect;
}

export const CONTENT_TOOLS: ToolDef[] = [
  def({
    name: 'restore_post',
    title: 'Restore a post from the trash',
    description: 'Brings a post or page back from the trash as a draft.',
    scope: 'content:write',
    annotations: change({ idempotent: true }),
    input: z.object({ site, id: id('Post id') }),
    async run(api, a) {
      return api('POST', `/posts/${a.id}/restore`, { site: a.site });
    },
  }),
  def({
    name: 'delete_post',
    title: 'Delete a post for good',
    description:
      'Permanently deletes a post or page that is already in the trash. This cannot be undone; ask the user first.',
    scope: 'content:write',
    annotations: change({ destructive: true }),
    input: z.object({ site, id: id('Post id') }),
    async run(api, a) {
      return api('DELETE', `/posts/${a.id}`, { site: a.site });
    },
  }),
  def({
    name: 'duplicate_post',
    title: 'Duplicate a post',
    description: 'Copies a post or page, with its terms, fields and layout, to a new draft.',
    scope: 'content:write',
    annotations: change(),
    input: z.object({ site, id: id('Post id') }),
    async run(api, a) {
      return api('POST', `/posts/${a.id}/duplicate`, { site: a.site });
    },
  }),
  def({
    name: 'translate_post',
    title: 'Start or connect a translation',
    description:
      'Connects versions of a page in different languages (hreflang and the language switcher). Pass locale to create a draft copy to translate, or existingPostId to connect a post you already have.',
    scope: 'content:write',
    annotations: change(),
    input: z.object({
      site,
      id: id('Post id'),
      locale: locale.optional(),
      existingPostId: id('A post that already holds the translation').optional(),
    }),
    async run(api, a) {
      if (!!a.locale === !!a.existingPostId) throw new Error('Pass either locale or existingPostId');
      return api('POST', `/posts/${a.id}/translations`, {
        site: a.site,
        body: a.locale ? { locale: a.locale } : { postId: a.existingPostId },
      });
    },
  }),
  def({
    name: 'bulk_update_posts',
    title: 'Change many posts at once',
    description:
      'Applies one change to up to 50 posts: publish, draft (unpublish), trash, restore, delete (for good, from the trash only), add/remove terms, set the author, or open/close comments. Publishing works through a few posts per call: call again with the returned "remaining" ids until it is empty.',
    scope: 'content:write',
    annotations: change({ destructive: true }),
    input: z.object({
      site,
      ids: z.array(z.number().int().positive()).min(1).max(50),
      action: z.enum(['publish', 'draft', 'trash', 'restore', 'delete', 'terms', 'author', 'comments']),
      addTermIds: z.array(z.number().int().positive()).max(50).optional().describe('For action terms'),
      removeTermIds: z.array(z.number().int().positive()).max(50).optional().describe('For action terms'),
      authorId: z.number().int().positive().optional().describe('For action author'),
      comments: z.enum(['open', 'closed']).optional().describe('For action comments'),
    }),
    async run(api, a) {
      const extra: Json = {};
      if (a.action === 'terms') Object.assign(extra, { add: a.addTermIds, remove: a.removeTermIds });
      if (a.action === 'author') extra.authorId = a.authorId;
      if (a.action === 'comments') extra.status = a.comments;
      return api('POST', '/posts/bulk', { site: a.site, body: { ids: a.ids, action: a.action, ...extra } });
    },
  }),
  def({
    name: 'update_term',
    title: 'Update a term',
    description:
      'Renames or moves a category, tag or other term. Changing the slug or parent changes its address; the old one redirects.',
    scope: 'content:write',
    annotations: change({ idempotent: true }),
    input: z.object({
      site,
      id: id('Term id, from list_terms'),
      name: z.string().min(1).max(200).optional(),
      slug: z.string().max(200).optional(),
      parentId: z.number().int().positive().nullable().optional().describe('null = top level'),
      description: z.string().max(5000).nullable().optional(),
    }),
    async run(api, { site, id, ...body }) {
      return api('PATCH', `/terms/${id}`, { site, body });
    },
  }),
  def({
    name: 'delete_term',
    title: 'Delete a term',
    description:
      'Deletes a category, tag or other term. Posts stay; they only lose the term. This cannot be undone.',
    scope: 'content:write',
    annotations: change({ destructive: true }),
    input: z.object({ site, id: id('Term id') }),
    async run(api, a) {
      return api('DELETE', `/terms/${a.id}`, { site: a.site });
    },
  }),
  def({
    name: 'update_redirect',
    title: 'Update a redirect',
    description: 'Changes a redirect. Only the fields you pass change; active: false switches it off.',
    scope: 'content:write',
    annotations: change({ idempotent: true }),
    input: z.object({
      site,
      id: id('Redirect id, from list_redirects'),
      source: RedirectFields.source.optional(),
      target: RedirectFields.target.optional(),
      status: RedirectFields.status.optional(),
      match: RedirectFields.match.optional(),
      active: RedirectFields.active.optional(),
      note: RedirectFields.note.optional(),
    }),
    async run(api, { site, id, ...patch }) {
      const { source, target, status, match, active, note } = merge(
        await findRedirect(api, site, id),
        patch,
      ) as Redirect;
      return api('PUT', `/redirects/${id}`, { site, body: { source, target, status, match, active, note } });
    },
  }),
  def({
    name: 'delete_redirects',
    title: 'Delete redirects',
    description: 'Deletes one or more redirects.',
    scope: 'content:write',
    annotations: change({ destructive: true }),
    input: z.object({ site, ids: z.array(z.number().int().positive()).min(1).max(500) }),
    async run(api, a) {
      return api('POST', '/redirects/delete', { site: a.site, body: { ids: a.ids } });
    },
  }),
  def({
    name: 'upload_media',
    title: 'Upload an image or file',
    description:
      'Adds a file to the media library from a public URL (up to 20 MB) or from base64 data (up to 4 MB). JPG, PNG, GIF, WebP, AVIF, MP4, WebM, MP3, OGG, WAV and PDF. Returns its id and address; WebP or AVIF around 1600 px wide loads fastest.',
    scope: 'content:write',
    annotations: { ...change(), openWorldHint: true },
    input: z.object({
      site,
      url: z.url().max(2048).optional().describe('Public address of the file'),
      data: z.string().optional().describe('The file as base64, instead of url'),
      filename: z.string().min(1).max(200).optional().describe('Name to store it under'),
      alt: z.string().max(500).optional().describe('What the image shows, for screen readers and search'),
      caption: z.string().max(2000).optional(),
      title: z.string().max(300).optional(),
    }),
    async run(api, { site, ...body }) {
      return api('POST', '/media/remote', { site, body });
    },
  }),
  def({
    name: 'update_media',
    title: 'Update a media item',
    description: 'Changes the alt text, caption, title or credit of a media item.',
    scope: 'content:write',
    annotations: change({ idempotent: true }),
    input: z.object({
      site,
      id: id('Media id'),
      alt: z.string().max(500).nullable().optional(),
      caption: z.string().max(2000).nullable().optional(),
      title: z.string().max(300).nullable().optional(),
      credit: z.string().max(300).nullable().optional(),
    }),
    async run(api, { site, id, ...body }) {
      return api('PATCH', `/media/${id}`, { site, body });
    },
  }),
  def({
    name: 'delete_media',
    title: 'Delete a media item',
    description:
      'Deletes a file from the media library and storage. Pages that still use it will show a broken image. This cannot be undone.',
    scope: 'content:write',
    annotations: change({ destructive: true }),
    input: z.object({ site, id: id('Media id') }),
    async run(api, a) {
      return api('DELETE', `/media/${a.id}`, { site: a.site });
    },
  }),
];

// ── the site itself ─────────────────────────────────────────────────────────────────────

interface Part {
  id: number;
  kind: 'header' | 'footer' | 'sidebar' | 'hook';
  name: string;
  data: Json;
  conditions: Conditions;
  hook: string | null;
  priority: number;
  active: boolean;
}
interface Appearance {
  customizer: Json;
  identity: Json;
  reading: Json;
  parts: Part[];
  menus: Json[];
  locations: Json[];
  presets: Json[];
  origin: string | null;
}
const appearance = (api: ApiCall, s: number) => api<Appearance>('GET', '/appearance', { site: s });

interface MenuItemIn {
  label?: string;
  url?: string;
  postId?: number;
  termId?: number;
  archive?: string;
  home?: boolean;
  newTab?: boolean;
  children?: MenuItemIn[];
}
const menuItem = (depth: number): z.ZodType<MenuItemIn> =>
  z.object({
    label: z.string().max(120).optional().describe('Text; empty uses the title of the linked post or term'),
    url: z.string().max(2048).optional().describe('Custom link: /path, https://…, mailto:, tel: or #id'),
    postId: z.number().int().positive().optional().describe('Link to a post or page by id'),
    termId: z.number().int().positive().optional().describe('Link to a category, tag… by id'),
    archive: name32.optional().describe('Link to a content type’s archive'),
    home: z.boolean().optional().describe('Link to the home page'),
    newTab: z.boolean().optional(),
    ...(depth > 1
      ? {
          children: z
            .array(menuItem(depth - 1))
            .max(50)
            .optional(),
        }
      : {}),
  }) as unknown as z.ZodType<MenuItemIn>;

function toMenuItem(i: MenuItemIn): Json {
  const kinds = [i.url, i.postId, i.termId, i.archive, i.home || undefined].filter((x) => x !== undefined);
  if (kinds.length !== 1)
    throw new Error('Each menu item needs exactly one of url, postId, termId, archive or home');
  return {
    kind: i.postId ? 'post' : i.termId ? 'term' : i.archive ? 'archive' : i.home ? 'home' : 'custom',
    label: i.label ?? (i.home ? 'Home' : ''),
    url: i.url ?? i.archive ?? null,
    objectId: i.postId ?? i.termId ?? null,
    target: i.newTab ? '_blank' : null,
    children: (i.children ?? []).map(toMenuItem),
  };
}

let serial = 0;
/**
 * Makes part data easy to write: elements and widgets get ids when they have none, and an html element,
 * html widget or hook may carry `content` (with `format`) instead of an editor document.
 */
export function preparePartData(v: unknown, key = ''): unknown {
  if (Array.isArray(v)) return v.map((x) => preparePartData(x, key));
  if (!isObj(v)) return v;
  const out: Json = {};
  for (const [k, x] of Object.entries(v)) out[k] = k === 'doc' ? x : preparePartData(x, k);
  if (typeof out.content === 'string' && (out.type === 'html' || !out.type)) {
    out.doc = contentFromInput(out.format === 'markdown' ? 'markdown' : 'html', out.content).doc;
    delete out.content;
    delete out.format;
  }
  if (typeof out.type === 'string' && out.type !== 'doc' && !out.id)
    out.id = `ai-${Date.now().toString(36)}-${(++serial).toString(36)}`;
  return out;
}

const manage = 'site:manage' as const;

export const SITE_TOOLS: ToolDef[] = [
  def({
    name: 'get_site_settings',
    title: 'Read site settings',
    description:
      'Reads the site’s name, language, tagline, logo, favicon, social links, contact details, front page, SEO settings, discussion settings and code (analytics, ads).',
    scope: 'content:read',
    annotations: read,
    input: z.object({ site }),
    async run(api, { site }) {
      // Editors may read part of this: what their role does not cover comes back as null.
      const get = <T>(path: string) =>
        api<T>('GET', path, { site }).catch((e) => {
          if (e instanceof ApiError && e.status === 403) return null;
          throw e;
        });
      const [general, look, seo, code, discussion] = await Promise.all([
        get<{ general: Json }>('/settings/general'),
        get<Appearance>('/appearance'),
        get<{ settings: Json }>('/seo/settings'),
        get<{ code: Json }>('/settings/code'),
        get<{ discussion: Json }>('/settings/discussion'),
      ]);
      return {
        ...general?.general,
        url: look?.origin ?? null,
        identity: look?.identity ?? null,
        reading: look?.reading ?? null,
        seo: seo?.settings ?? null,
        discussion: discussion?.discussion ?? null,
        code: code?.code ?? null,
      };
    },
  }),
  def({
    name: 'update_site_settings',
    title: 'Change site settings',
    description:
      'Changes the site’s name, tagline, logo, favicon, social links, contact details, language, time zone or front page. Only what you pass changes. Upload the logo first with upload_media and pass its id.',
    scope: manage,
    annotations: change({ idempotent: true }),
    input: z.object({
      site,
      name: z.string().min(1).max(120).optional(),
      locale: locale.optional(),
      timezone: z.string().max(60).optional().describe('IANA time zone, e.g. Asia/Karachi'),
      tagline: z.string().max(200).optional(),
      logoMediaId: z.number().int().positive().nullable().optional().describe('null shows the site name'),
      logoWidth: z.number().int().min(40).max(400).optional().describe('Pixels'),
      faviconMediaId: z
        .number()
        .int()
        .positive()
        .nullable()
        .optional()
        .describe('A square PNG of 512 px or more works everywhere'),
      social: z
        .array(z.object({ network: z.enum(SOCIAL_NETWORKS), url: z.string().max(2048) }))
        .max(12)
        .optional()
        .describe('Replaces the whole list'),
      contact: z
        .object({
          phone: z.string().max(40).optional(),
          email: z.string().max(200).optional(),
          address: z.string().max(300).optional(),
        })
        .optional(),
      frontPageId: z
        .number()
        .int()
        .positive()
        .nullable()
        .optional()
        .describe('Published page to show as the home page; null shows the latest posts'),
      postsPageId: z
        .number()
        .int()
        .positive()
        .nullable()
        .optional()
        .describe('Published page that lists the posts when a front page is set'),
      postsPerPage: z.number().int().min(1).max(50).optional(),
    }),
    async run(api, a) {
      const out: Json = {};
      const set = (o: Json) => Object.values(o).some((v) => v !== undefined);
      const general = { name: a.name, locale: a.locale, timezone: a.timezone };
      const identity = {
        tagline: a.tagline,
        logoMediaId: a.logoMediaId,
        logoWidth: a.logoWidth,
        iconMediaId: a.faviconMediaId,
        social: a.social,
        contact: a.contact,
      };
      const reading = {
        front: a.frontPageId === undefined ? undefined : a.frontPageId ? 'page' : 'posts',
        frontPageId: a.frontPageId,
        postsPageId: a.postsPageId,
        perPage: a.postsPerPage,
      };
      if (![general, identity, reading].some(set)) throw new Error('Nothing to change');
      const look = set(identity) || set(reading) ? await appearance(api, a.site) : null;
      if (set(general))
        Object.assign(out, await api('PUT', '/settings/general', { site: a.site, body: general }));
      if (set(identity))
        Object.assign(
          out,
          await api('PUT', '/appearance/identity', { site: a.site, body: merge(look!.identity, identity) }),
        );
      if (set(reading))
        Object.assign(
          out,
          await api('PUT', '/settings/reading', { site: a.site, body: merge(look!.reading, reading) }),
        );
      return out;
    },
  }),
  def({
    name: 'update_seo_settings',
    title: 'Change site-wide SEO settings',
    description:
      'Merges changes into the SEO settings shown by get_site_settings (title templates, social image, organization, sitemap, robots.txt, llms.txt, IndexNow). Use the same structure.',
    scope: manage,
    annotations: change({ idempotent: true }),
    input: z.object({ site, changes: z.record(z.string(), z.unknown()) }),
    async run(api, a) {
      const cur = await api<{ settings: Json }>('GET', '/seo/settings', { site: a.site });
      return api('PUT', '/seo/settings', { site: a.site, body: merge(cur.settings, a.changes) });
    },
  }),
  def({
    name: 'list_menus',
    title: 'List menus',
    description:
      'Lists the menus with their items and where each is shown (location primary, secondary or footer).',
    scope: 'content:read',
    annotations: read,
    input: z.object({ site }),
    async run(api, { site }) {
      return api('GET', '/menus', { site, query: { items: 1 } });
    },
  }),
  def({
    name: 'save_menu',
    title: 'Create or change a menu',
    description:
      'Creates a menu, or replaces an existing one when you pass its id (all items, in order; up to 3 levels). The location primary is the header menu.',
    scope: manage,
    annotations: change({ idempotent: true }),
    input: z.object({
      site,
      id: id('Menu id, to change an existing menu').optional(),
      name: z.string().min(1).max(80),
      location: z.enum(['primary', 'secondary', 'footer']).nullable().default(null),
      items: z.array(menuItem(3)).max(150),
    }),
    async run(api, a) {
      const body = { name: a.name, location: a.location, items: a.items.map(toMenuItem) };
      return api(a.id ? 'PUT' : 'POST', a.id ? `/menus/${a.id}` : '/menus', { site: a.site, body });
    },
  }),
  def({
    name: 'delete_menu',
    title: 'Delete a menu',
    description: 'Deletes a menu. The pages it links to stay.',
    scope: manage,
    annotations: change({ destructive: true }),
    input: z.object({ site, id: id('Menu id') }),
    async run(api, a) {
      return api('DELETE', `/menus/${a.id}`, { site: a.site });
    },
  }),
  def({
    name: 'get_theme',
    title: 'Read the theme',
    description:
      'Reads the theme settings (colours, fonts, layout, custom CSS) and every header, footer, sidebar and hook with its content. Set schema to true once to also get the JSON Schemas for update_theme and save_theme_part.',
    scope: 'content:read',
    annotations: read,
    input: z.object({ site, schema: z.boolean().default(false) }),
    async run(api, a) {
      const look = await appearance(api, a.site);
      const js = (s: z.ZodType) => z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' });
      return {
        settings: look.customizer,
        parts: look.parts,
        presets: look.presets,
        ...(a.schema
          ? {
              schemas: {
                settings: js(Customizer),
                header: js(HeaderData),
                footer: js(FooterData),
                sidebar: js(SidebarData),
              },
            }
          : {}),
      };
    },
  }),
  def({
    name: 'update_theme',
    title: 'Change theme settings',
    description:
      'Merges changes into the theme settings shown by get_theme: colors (palette of 9: accent, accent hover, headings, text, muted, borders, subtle background, background, text on accent), typography, layout, single, archive, search. Arrays are replaced whole.',
    scope: manage,
    annotations: change({ idempotent: true }),
    input: z.object({ site, changes: z.record(z.string(), z.unknown()) }),
    async run(api, a) {
      const { customizer } = await appearance(api, a.site);
      return api('PUT', '/appearance/customizer', { site: a.site, body: merge(customizer, a.changes) });
    },
  }),
  def({
    name: 'set_custom_css',
    title: 'Set the site’s own CSS',
    description:
      'Replaces (or adds to) the custom CSS printed after the theme’s styles on every page. Theme colours are the variables --p1 to --p9. Keep it small: it is part of every page.',
    scope: manage,
    annotations: change({ idempotent: true }),
    input: z.object({
      site,
      css: z.string().max(50_000),
      mode: z.enum(['replace', 'append']).default('replace'),
    }),
    async run(api, a) {
      const { customizer } = await appearance(api, a.site);
      const old = typeof customizer.css === 'string' ? customizer.css : '';
      const css = a.mode === 'append' && old ? `${old}\n${a.css}` : a.css;
      const r = await api<{ customizer: { css: string } }>('PUT', '/appearance/customizer', {
        site: a.site,
        body: { ...customizer, css },
      });
      return { css: r.customizer.css };
    },
  }),
  def({
    name: 'apply_theme_preset',
    title: 'Apply a theme preset',
    description:
      'Switches to a ready-made design (names from get_theme). Replaces the colours, header, footer, sidebars and hooks; content, menus and custom CSS stay. Ask the user first.',
    scope: manage,
    annotations: change({ destructive: true }),
    input: z.object({ site, preset: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/) }),
    async run(api, a) {
      return api('POST', `/appearance/presets/${a.preset}/apply`, { site: a.site });
    },
  }),
  def({
    name: 'save_theme_part',
    title: 'Create or change a header, footer, sidebar or hook',
    description:
      'Saves one theme part. Read the current part with get_theme, change its data and send the whole data back with its id; leave id out to add a new part. A footer has rows top/main/bottom with cols (lists of elements); a sidebar has a handle and widgets; a header has desktop/mobile rows with slots. For an element or widget of type "html" (and for hooks) write its text as content with format "html" or "markdown". Example widget: {"type":"html","title":"About","content":"<p>Hello</p>","format":"html"}.',
    scope: manage,
    annotations: change({ idempotent: true }),
    input: z.object({
      site,
      id: id('Part id, to change an existing part').optional(),
      kind: z.enum(['header', 'footer', 'sidebar', 'hook']),
      name: z.string().min(1).max(80).optional(),
      data: z.record(z.string(), z.unknown()),
      conditions: Conditions.optional().describe('Where it shows; default everywhere'),
      hook: z.enum(HOOKS).optional().describe('Position, for kind hook'),
      priority: z.number().int().min(0).max(1000).optional(),
      active: z.boolean().optional(),
    }),
    async run(api, a) {
      const old = a.id ? (await appearance(api, a.site)).parts.find((p) => p.id === a.id) : null;
      if (a.id && !old) throw new ApiError(404, 'Part not found');
      const body = {
        kind: a.kind,
        name: a.name ?? old?.name ?? a.kind,
        data: preparePartData(a.data),
        conditions: a.conditions ?? old?.conditions ?? { all: true },
        hook: a.hook ?? old?.hook ?? null,
        priority: a.priority ?? old?.priority ?? 10,
        active: a.active ?? old?.active ?? true,
      };
      return api(a.id ? 'PUT' : 'POST', `/appearance/parts${a.id ? `/${a.id}` : ''}`, { site: a.site, body });
    },
  }),
  def({
    name: 'delete_theme_part',
    title: 'Delete a theme part',
    description: 'Deletes a header, footer, sidebar or hook. This cannot be undone.',
    scope: manage,
    annotations: change({ destructive: true }),
    input: z.object({ site, id: id('Part id, from get_theme') }),
    async run(api, a) {
      return api('DELETE', `/appearance/parts/${a.id}`, { site: a.site });
    },
  }),
  def({
    name: 'render_page',
    title: 'See the HTML of a page',
    description:
      'Renders a page of the live site now, past every cache, and returns its HTML. Use it to check a change.',
    scope: manage,
    annotations: read,
    input: z.object({
      site,
      path: z.string().max(2048).default('/').describe('Path, e.g. /about'),
      part: z.enum(['body', 'all']).default('body').describe('body leaves out the head'),
    }),
    async run(api, a) {
      const r = await api<{ kind: string; status: number; html?: string; location?: string }>(
        'POST',
        '/appearance/preview',
        { site: a.site, body: { path: a.path } },
      );
      if (!r.html) return { ...r };
      const body = a.part === 'body' ? r.html.slice(Math.max(0, r.html.indexOf('<body'))) : r.html;
      return { status: r.status, truncated: body.length > 100_000, html: body.slice(0, 100_000) };
    },
  }),
  def({
    name: 'set_site_code',
    title: 'Set analytics, ads and scripts',
    description:
      'Changes the code printed on every page: Google Analytics (ga4), Tag Manager (gtm), AdSense (adsense), own HTML for head and body, ads.txt, and contentScripts (lets scripts and iframes inside HTML blocks run). Only what you pass changes; an empty string clears a field. Scripts run for every visitor: only add code the user gave or asked for.',
    scope: manage,
    annotations: change({ idempotent: true }),
    input: z.object({
      site,
      ga4: z.string().max(40).optional().describe('G-XXXXXXXXXX'),
      gtm: z.string().max(40).optional().describe('GTM-XXXXXXX'),
      adsense: z.string().max(40).optional().describe('ca-pub-…'),
      head: z.string().max(30_000).optional(),
      body: z.string().max(30_000).optional(),
      adsTxt: z.string().max(100_000).optional(),
      contentScripts: z.boolean().optional(),
    }),
    async run(api, { site, ...patch }) {
      const { code } = await api<{ code: SiteCode }>('GET', '/settings/code', { site });
      return api('PUT', '/settings/code', { site, body: merge(code, patch) });
    },
  }),
  def({
    name: 'clear_cache',
    title: 'Clear the page cache',
    description:
      'Makes every stored copy of the site’s pages out of date, so visitors get freshly built pages. Publishing already does this for the pages it touches; use it when something still looks old.',
    scope: manage,
    annotations: change({ idempotent: true }),
    input: z.object({ site }),
    async run(api, a) {
      return api('POST', '/cache/clear', { site: a.site });
    },
  }),
  def({
    name: 'list_comments',
    title: 'List comments',
    description: 'Lists comments by status (pending first), 30 per page, with the number in each status.',
    scope: 'content:read',
    annotations: read,
    input: z.object({
      site,
      status: z.enum(['pending', 'approved', 'spam', 'trash']).default('pending'),
      postId: z.number().int().positive().optional(),
      page: z.number().int().min(1).max(10_000).default(1),
    }),
    async run(api, a) {
      return api('GET', '/comments', {
        site: a.site,
        query: { status: a.status, post: a.postId, page: a.page },
      });
    },
  }),
  def({
    name: 'moderate_comments',
    title: 'Moderate comments',
    description:
      'Approves comments, marks them as spam, moves them to the trash or back to pending, or deletes them for good (from spam or trash only).',
    scope: manage,
    annotations: change({ destructive: true }),
    input: z.object({
      site,
      ids: z.array(z.number().int().positive()).min(1).max(200),
      action: z.enum(['approve', 'pending', 'spam', 'trash', 'delete']),
    }),
    async run(api, { site, ...body }) {
      return api('POST', '/comments/bulk', { site, body });
    },
  }),
  def({
    name: 'reply_to_comment',
    title: 'Reply to a comment',
    description:
      'Publishes a reply in the user’s name (and approves the comment it answers). Only reply when the user asked you to.',
    scope: manage,
    annotations: change(),
    input: z.object({ site, id: id('Comment id'), body: z.string().min(1).max(5000) }),
    async run(api, a) {
      return api('POST', `/comments/${a.id}/reply`, { site: a.site, body: { body: a.body } });
    },
  }),
  def({
    name: 'update_discussion_settings',
    title: 'Change comment settings',
    description:
      'Switches comments on or off and sets moderation. allPosts opens or closes comments on every existing post too.',
    scope: manage,
    annotations: change({ idempotent: true }),
    input: z.object({
      site,
      enabled: z.boolean().optional(),
      moderation: z
        .enum(['all', 'links', 'none'])
        .optional()
        .describe('Which new comments wait for approval'),
      closeAfterDays: z.number().int().min(0).max(3650).optional().describe('0 = never'),
      allPosts: z.enum(['open', 'closed']).optional(),
    }),
    async run(api, { site, ...patch }) {
      const { discussion } = await api<{ discussion: Json }>('GET', '/settings/discussion', { site });
      return api('PUT', '/settings/discussion', { site, body: merge(discussion, patch) });
    },
  }),
  def({
    name: 'save_content_type',
    title: 'Create or change a content type',
    description:
      'Adds a content type such as recipe or event, or changes one. rewriteBase is the first part of its addresses (/recipes/…).',
    scope: manage,
    annotations: change({ idempotent: true }),
    input: z.object({
      site,
      name: name32,
      labelSingular: z.string().min(1).max(60),
      labelPlural: z.string().min(1).max(60),
      hierarchical: z.boolean().default(false),
      hasArchive: z.boolean().default(true),
      rewriteBase: z.string().max(60),
    }),
    async run(api, { site, ...body }) {
      return api('PUT', `/types/${body.name}`, { site, body });
    },
  }),
  def({
    name: 'save_taxonomy',
    title: 'Create or change a taxonomy',
    description: 'Adds a way to group content (like categories), or changes one.',
    scope: manage,
    annotations: change({ idempotent: true }),
    input: z.object({
      site,
      name: z.string().regex(/^[a-z][a-z0-9_]{0,19}$/),
      labelSingular: z.string().min(1).max(60),
      labelPlural: z.string().min(1).max(60),
      hierarchical: z.boolean().default(false),
      rewriteBase: z.string().min(1).max(60),
      objectTypes: z.array(name32).min(1).max(20).describe('Content types it applies to'),
    }),
    async run(api, { site, ...body }) {
      return api('PUT', `/taxonomies/${body.name}`, { site, body });
    },
  }),
];
