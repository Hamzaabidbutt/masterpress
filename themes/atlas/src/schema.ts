/**
 * Atlas data model: customizer settings, header/footer layouts, sidebars, hooks and display conditions.
 * These Zod schemas are the API contract (the Worker validates admin saves with them); renderers import
 * the inferred TYPES only, so public rendering never loads Zod.
 */
import * as z from 'zod';

// ── shared ────────────────────────────────────────────────────────────────────────────────

const HEX = /^#[0-9a-f]{6}$/i;
export const Color = z.string().regex(HEX, 'Use a #rrggbb colour');
/** A palette slot (1–9) or a literal colour. Empty = inherit. */
export const ColorRef = z.union([z.literal(''), z.string().regex(/^p[1-9]$/), Color]);
export type ColorRef = z.infer<typeof ColorRef>;

const Id = z.string().regex(/^[a-z0-9-]{1,40}$/);
const Label = z.string().trim().max(120);
export const SafeUrl = z
  .string()
  .trim()
  .max(2048)
  .refine(
    (u) => u === '' || /^(https?:\/\/|mailto:|tel:|\/(?!\/)|#)/i.test(u),
    'Use an https://, mailto:, tel:, / or # link',
  );
/** Editor (Tiptap) JSON kept beside rendered html so the builder can re-open it. Shape is checked by the walker. */
const Doc = z
  .object({ type: z.literal('doc') })
  .passthrough()
  .optional();
/** Sidebar/menu handles used by elements and widgets. */
export const Handle = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'Lowercase letters, numbers and dashes');

// ── conditions ────────────────────────────────────────────────────────────────────────────

/**
 * Where a part or hook applies. Rules (most specific wins when several parts match):
 *   post:<id>, in-term:<id> (singular posts in a term), term:<id> (that term's archive),
 *   single:<type>, archive:<type>, author, front, home (blog index), search, 404, singular, archive.
 */
export const RULE_RE =
  /^(post:\d{1,15}|in-term:\d{1,15}|term:\d{1,15}|single:[a-z][a-z0-9_]{0,31}|archive:[a-z][a-z0-9_]{0,31}|author|front|home|search|404|singular|archive)$/;
export const Rule = z.string().regex(RULE_RE, 'Unknown condition');
export const Conditions = z.union([
  z.object({ all: z.literal(true) }),
  z.object({ include: z.array(Rule).min(1).max(50), exclude: z.array(Rule).max(50).default([]) }),
]);
export type Conditions = z.infer<typeof Conditions>;

// ── elements (header + footer builder) ────────────────────────────────────────────────────

const base = { id: Id };
export const Element = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('logo'), showTagline: z.boolean().default(false) }),
  z.object({ ...base, type: z.literal('nav'), menu: Handle, label: Label.default('Main') }),
  z.object({ ...base, type: z.literal('search'), style: z.enum(['form', 'icon']).default('icon') }),
  z.object({
    ...base,
    type: z.literal('button'),
    label: Label.min(1),
    url: SafeUrl,
    style: z.enum(['primary', 'secondary']).default('primary'),
  }),
  /** Block content: the admin sends `doc` (editor JSON); the server stores it plus its walker `html`. */
  z.object({ ...base, type: z.literal('html'), html: z.string().max(20_000).default(''), doc: Doc }),
  z.object({ ...base, type: z.literal('social') }),
  z.object({ ...base, type: z.literal('divider') }),
  z.object({
    ...base,
    type: z.literal('contact'),
    items: z.array(z.enum(['phone', 'email', 'address'])).default(['phone', 'email']),
  }),
  z.object({ ...base, type: z.literal('widgets'), sidebar: Handle }),
  z.object({ ...base, type: z.literal('lang') }),
  z.object({ ...base, type: z.literal('toggle'), label: Label.default('Menu') }),
  z.object({
    ...base,
    type: z.literal('copyright'),
    text: z.string().max(300).default('© {year} {site_title}'),
  }),
]);
export type Element = z.infer<typeof Element>;
export type ElementType = Element['type'];

const Elements = z.array(Element).max(12).default([]);

// ── header ────────────────────────────────────────────────────────────────────────────────

export const SLOTS = ['left', 'centerLeft', 'center', 'centerRight', 'right'] as const;
export type Slot = (typeof SLOTS)[number];
export const ROWS = ['top', 'main', 'bottom'] as const;
export type RowName = (typeof ROWS)[number];

export const HeaderRow = z.object({
  height: z.number().int().min(24).max(200).default(64),
  contained: z.boolean().default(true),
  background: ColorRef.default(''),
  text: ColorRef.default(''),
  border: z.boolean().default(false),
  slots: z
    .object({
      left: Elements,
      centerLeft: Elements,
      center: Elements,
      centerRight: Elements,
      right: Elements,
    })
    .default({ left: [], centerLeft: [], center: [], centerRight: [], right: [] }),
});
export type HeaderRow = z.infer<typeof HeaderRow>;

const emptyRow = (height: number) => HeaderRow.parse({ height });
const HeaderRows = z
  .object({ top: HeaderRow, main: HeaderRow, bottom: HeaderRow })
  .default({ top: emptyRow(40), main: emptyRow(72), bottom: emptyRow(48) });

export const HeaderData = z.object({
  desktop: HeaderRows,
  mobile: HeaderRows,
  /** Off-canvas drawer content (mobile). Opened by a `toggle` element; uses the popover attribute, no JS. */
  drawer: Elements,
  sticky: z.enum(['none', 'top', 'main', 'bottom', 'all']).default('none'),
  /** Header overlays the first section on these contexts (e.g. ["front"]). */
  transparentOn: z.array(Rule).max(20).default([]),
  shrink: z.boolean().default(false),
});
export type HeaderData = z.infer<typeof HeaderData>;

// ── footer ────────────────────────────────────────────────────────────────────────────────

export const FOOTER_LAYOUTS = ['equal', '2-1', '1-2', '1-1-2', '2-1-1', '1-2-1'] as const;
export const FooterRow = z.object({
  columns: z.number().int().min(1).max(6).default(1),
  layout: z.enum(FOOTER_LAYOUTS).default('equal'),
  contained: z.boolean().default(true),
  background: ColorRef.default(''),
  text: ColorRef.default(''),
  /** Below which width the columns stack. */
  stack: z.enum(['mobile', 'tablet', 'never']).default('tablet'),
  align: z.enum(['start', 'center', 'end']).default('start'),
  cols: z.array(Elements).max(6).default([]),
});
export type FooterRow = z.infer<typeof FooterRow>;

export const FooterData = z.object({
  top: FooterRow.extend({ visible: z.boolean().default(false) }),
  main: FooterRow.extend({ visible: z.boolean().default(true) }),
  bottom: FooterRow.extend({ visible: z.boolean().default(true) }),
});
export type FooterData = z.infer<typeof FooterData>;

// ── sidebars (widget areas) ───────────────────────────────────────────────────────────────

const wbase = { id: Id, title: Label.default('') };
export const Widget = z.discriminatedUnion('type', [
  z.object({
    ...wbase,
    type: z.literal('recent-posts'),
    postType: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,31}$/)
      .default('post'),
    count: z.number().int().min(1).max(10).default(5),
    showDate: z.boolean().default(true),
    showImage: z.boolean().default(false),
  }),
  z.object({
    ...wbase,
    type: z.literal('terms'),
    taxonomy: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,31}$/)
      .default('category'),
    style: z.enum(['list', 'cloud']).default('list'),
    showCount: z.boolean().default(false),
  }),
  z.object({ ...wbase, type: z.literal('search') }),
  z.object({ ...wbase, type: z.literal('menu'), menu: Handle }),
  z.object({ ...wbase, type: z.literal('social') }),
  z.object({ ...wbase, type: z.literal('html'), html: z.string().max(20_000).default(''), doc: Doc }),
  z.object({ ...wbase, type: z.literal('author') }),
  z.object({ ...wbase, type: z.literal('toc') }),
  z.object({ ...wbase, type: z.literal('related'), count: z.number().int().min(1).max(8).default(4) }),
]);
export type Widget = z.infer<typeof Widget>;

export const SidebarData = z.object({
  handle: Handle,
  widgets: z.array(Widget).max(20).default([]),
  sticky: z.boolean().default(false),
});
export type SidebarData = z.infer<typeof SidebarData>;

// ── hooks (content injected at named points) ──────────────────────────────────────────────

export const HOOKS = [
  'before_header',
  'after_header',
  'before_title',
  'after_title',
  'before_content',
  'after_content',
  'before_footer',
] as const;
export type HookName = (typeof HOOKS)[number];
export const HookData = z.object({ html: z.string().max(50_000).default(''), doc: Doc });
export type HookData = z.infer<typeof HookData>;

// ── customizer ────────────────────────────────────────────────────────────────────────────

/** System font stacks: zero bytes downloaded, no layout shift, no third-party requests. */
export const FONT_STACKS = {
  system: "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
  humanist: "Seravek, 'Gill Sans Nova', Ubuntu, Calibri, 'DejaVu Sans', source-sans-pro, sans-serif",
  geometric: "Avenir, Montserrat, Corbel, 'URW Gothic', source-sans-pro, sans-serif",
  transitional: "Charter, 'Bitstream Charter', 'Sitka Text', Cambria, serif",
  oldstyle: "'Iowan Old Style', 'Palatino Linotype', 'URW Palladio L', P052, serif",
  slab: "Rockwell, 'Rockwell Nova', 'Roboto Slab', 'DejaVu Serif', 'Sitka Small', serif",
  mono: "ui-monospace, 'Cascadia Code', 'Source Code Pro', Menlo, Consolas, 'DejaVu Sans Mono', monospace",
} as const;
export type FontKey = keyof typeof FONT_STACKS;
const Font = z.enum(Object.keys(FONT_STACKS) as [FontKey, ...FontKey[]]);

export const META_ITEMS = ['author', 'date', 'updated', 'terms', 'reading'] as const;

const SingleLayout = z.object({
  style: z.enum(['normal', 'narrow', 'full', 'boxed']).default('normal'),
  sidebar: z.enum(['none', 'left', 'right']).default('right'),
  sidebarName: Handle.default('primary'),
  title: z.enum(['content', 'above', 'hidden']).default('content'),
  breadcrumbs: z.boolean().default(true),
  meta: z.array(z.enum(META_ITEMS)).max(5).default(['author', 'date', 'reading']),
  featured: z.enum(['above', 'below-title', 'hidden']).default('below-title'),
  authorBox: z.boolean().default(false),
  related: z.boolean().default(true),
  prevNext: z.boolean().default(true),
});
export type SingleLayout = z.infer<typeof SingleLayout>;

const ArchiveLayout = z.object({
  style: z.enum(['normal', 'full', 'boxed']).default('normal'),
  sidebar: z.enum(['none', 'left', 'right']).default('right'),
  sidebarName: Handle.default('primary'),
  cards: z.enum(['grid', 'list']).default('grid'),
  columns: z.number().int().min(1).max(4).default(2),
  excerptWords: z.number().int().min(0).max(80).default(24),
  showImage: z.boolean().default(true),
  meta: z.array(z.enum(META_ITEMS)).max(5).default(['date']),
});
export type ArchiveLayout = z.infer<typeof ArchiveLayout>;

const DEFAULT_PALETTE = [
  '#2b59c3', // p1 accent
  '#1e40af', // p2 accent hover
  '#111827', // p3 strongest text / headings
  '#374151', // p4 body text
  '#6b7280', // p5 muted
  '#e5e7eb', // p6 borders
  '#f3f4f6', // p7 subtle background
  '#ffffff', // p8 background
  '#ffffff', // p9 on-accent text
];
const DEFAULT_DARK = [
  '#8ab4ff',
  '#b3cdff',
  '#f9fafb',
  '#e5e7eb',
  '#9ca3af',
  '#374151',
  '#1f2937',
  '#111827',
  '#0b1020',
];

export const Customizer = z.object({
  colors: z
    .object({
      palette: z.array(Color).length(9).default(DEFAULT_PALETTE),
      /** Dark palette, used with prefers-color-scheme when `darkMode` is "auto". */
      dark: z.array(Color).length(9).default(DEFAULT_DARK),
      darkMode: z.enum(['off', 'auto']).default('off'),
      link: ColorRef.default('p1'),
      linkHover: ColorRef.default('p2'),
      buttonBg: ColorRef.default('p1'),
      buttonText: ColorRef.default('p9'),
    })
    .prefault({}),
  typography: z
    .object({
      body: Font.default('system'),
      heading: Font.default('system'),
      baseSize: z.number().min(14).max(22).default(17),
      scale: z.number().min(1.067).max(1.5).default(1.25),
      lineHeight: z.number().min(1.2).max(2).default(1.65),
      headingWeight: z.number().int().min(300).max(900).multipleOf(100).default(700),
    })
    .prefault({}),
  layout: z
    .object({
      container: z.number().int().min(720).max(1920).default(1200),
      narrow: z.number().int().min(480).max(1000).default(720),
      sidebar: z.number().int().min(200).max(480).default(320),
      gap: z.number().int().min(8).max(96).default(40),
      radius: z.number().int().min(0).max(32).default(6),
    })
    .prefault({}),
  single: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), SingleLayout).default({}),
  archive: ArchiveLayout.prefault({}),
  search: ArchiveLayout.prefault({}),
  /** Speculation Rules prefetch. Each prefetch costs a Worker request, so "conservative" by default. */
  prefetch: z.enum(['off', 'conservative', 'moderate']).default('conservative'),
  /** Extra CSS, printed after everything else on every page. */
  css: z
    .string()
    .max(50_000)
    .refine((v) => !/<\/style/i.test(v), 'CSS cannot contain </style')
    .default(''),
});
export type Customizer = z.infer<typeof Customizer>;

/** Fully defaulted customizer from partial (or invalid → defaults) stored input. */
export function parseCustomizer(input: unknown): Customizer {
  const r = Customizer.safeParse(input ?? {});
  return r.success ? r.data : Customizer.parse({});
}

export const singleDefaults = (type: string): SingleLayout =>
  type === 'page'
    ? SingleLayout.parse({
        sidebar: 'none',
        breadcrumbs: false,
        meta: [],
        related: false,
        prevNext: false,
        featured: 'above',
      })
    : SingleLayout.parse({});

// ── site identity (settings key "site.identity") ──────────────────────────────────────────

export const SOCIAL_NETWORKS = [
  'x',
  'facebook',
  'instagram',
  'linkedin',
  'youtube',
  'github',
  'mastodon',
  'bluesky',
  'tiktok',
  'pinterest',
  'rss',
] as const;
export const Identity = z.object({
  tagline: z.string().trim().max(200).default(''),
  logoMediaId: z.number().int().positive().nullable().default(null),
  logoWidth: z.number().int().min(40).max(400).default(160),
  iconMediaId: z.number().int().positive().nullable().default(null),
  social: z
    .array(z.object({ network: z.enum(SOCIAL_NETWORKS), url: SafeUrl }))
    .max(12)
    .default([]),
  contact: z
    .object({
      phone: z.string().trim().max(40).default(''),
      email: z.string().trim().max(200).default(''),
      address: z.string().trim().max(300).default(''),
    })
    .default({ phone: '', email: '', address: '' }),
});
export type Identity = z.infer<typeof Identity>;

// ── reading (settings key "reading") ──────────────────────────────────────────────────────

export const Reading = z.object({
  /** Home page shows latest posts, or a static page. */
  front: z.enum(['posts', 'page']).default('posts'),
  frontPageId: z.number().int().positive().nullable().default(null),
  /** When the front is a static page, the blog index lives at this page's URL. */
  postsPageId: z.number().int().positive().nullable().default(null),
  perPage: z.number().int().min(1).max(50).default(10),
});
export type Reading = z.infer<typeof Reading>;

// ── stored part rows (theme_parts.data by kind) ───────────────────────────────────────────

export const PART_KINDS = ['header', 'footer', 'sidebar', 'hook'] as const;
export type PartKind = (typeof PART_KINDS)[number];
export const PartData = {
  header: HeaderData,
  footer: FooterData,
  sidebar: SidebarData,
  hook: HookData,
} as const;

// ── menus ─────────────────────────────────────────────────────────────────────────────────

export const MENU_ITEM_KINDS = ['custom', 'post', 'term', 'archive', 'home'] as const;
export const MAX_MENU_ITEMS = 150;
export const MAX_MENU_DEPTH = 3;
export interface MenuItemInput {
  kind: (typeof MENU_ITEM_KINDS)[number];
  /** Empty = use the referenced post/term/type title. */
  label: string;
  /** custom: the link; archive: the post type name. */
  url: string | null;
  /** post/term id. */
  objectId: number | null;
  target: '_blank' | null;
  rel: string | null;
  cls: string | null;
  children: MenuItemInput[];
}
export const MenuItem: z.ZodType<MenuItemInput, unknown> = z.lazy(() =>
  z
    .object({
      kind: z.enum(MENU_ITEM_KINDS),
      label: Label.default(''),
      url: z.string().trim().max(2048).nullable().default(null),
      objectId: z.number().int().positive().nullable().default(null),
      target: z.literal('_blank').nullable().default(null),
      rel: z
        .string()
        .regex(/^[a-z ]{0,60}$/)
        .nullable()
        .default(null),
      cls: z
        .string()
        .regex(/^[a-zA-Z0-9_ -]{0,80}$/)
        .nullable()
        .default(null),
      children: z.array(MenuItem).max(50).default([]),
    })
    .superRefine((it, ctx) => {
      if (it.kind === 'custom') {
        if (!it.url || !SafeUrl.safeParse(it.url).success)
          ctx.addIssue({
            code: 'custom',
            path: ['url'],
            message: 'Use an https://, mailto:, tel:, / or # link',
          });
        if (!it.label)
          ctx.addIssue({ code: 'custom', path: ['label'], message: 'A custom link needs a label' });
      } else if (it.kind === 'archive') {
        if (!it.url || !/^[a-z][a-z0-9_]{0,31}$/.test(it.url))
          ctx.addIssue({ code: 'custom', path: ['url'], message: 'Choose a post type' });
      } else if ((it.kind === 'post' || it.kind === 'term') && !it.objectId) {
        ctx.addIssue({ code: 'custom', path: ['objectId'], message: 'Choose what to link to' });
      }
    }),
);
export const MenuInput = z.object({
  name: z.string().trim().min(1).max(80),
  location: Handle.nullable().default(null),
  items: z.array(MenuItem).max(MAX_MENU_ITEMS).default([]),
});
export type MenuInput = z.infer<typeof MenuInput>;

/** Depth and total count of a menu tree (limits are checked by the API). */
export function menuStats(items: MenuItemInput[], depth = 1): { count: number; depth: number } {
  let count = 0;
  let max = items.length ? depth : depth - 1;
  for (const it of items) {
    const s = menuStats(it.children, depth + 1);
    count += 1 + s.count;
    max = Math.max(max, s.depth);
  }
  return { count, depth: max };
}
