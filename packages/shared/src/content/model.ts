/**
 * Content model definitions shared by the Worker (validation/enforcement) and the admin UI (forms).
 * Custom post types, taxonomies and field groups (ACF-style) are per-site rows; values live in post_meta.
 */
import * as z from 'zod';

/** Names that would collide with routes, built-ins or WordPress import semantics. */
export const RESERVED_NAMES = new Set([
  'attachment',
  'revision',
  'nav_menu',
  'nav_menu_item',
  'custom_css',
  'oembed_cache',
  'user_request',
  'action',
  'author',
  'order',
  'theme',
  'search',
  'feed',
  'admin',
  'api',
  'media',
  'tag',
  'type',
  'page_template',
  'post_format',
  'link_category',
  'term',
  'terms',
  'sitemap',
  'robots',
]);
export const BUILTIN_POST_TYPES = ['post', 'page'] as const;
export const BUILTIN_TAXONOMIES = ['category', 'post_tag'] as const;

const name = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,19}$/, 'lowercase letters, numbers, underscores; max 20; starts with a letter');
const label = z.string().trim().min(1).max(60);
/** URL base segment(s): "" (root), "products", "docs/guides". */
export const RewriteBase = z
  .string()
  .regex(
    /^$|^[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*){0,2}$/,
    'like "products" or "docs/guides"',
  );

export const SUPPORTS = [
  'title',
  'editor',
  'excerpt',
  'thumbnail',
  'comments',
  'revisions',
  'author',
  'page-attributes',
  'custom-fields',
] as const;

export const PostTypeInput = z.object({
  name,
  labelSingular: label,
  labelPlural: label,
  hierarchical: z.boolean().default(false),
  public: z.boolean().default(true),
  hasArchive: z.boolean().default(true),
  rewriteBase: RewriteBase,
  supports: z
    .array(z.enum(SUPPORTS))
    .max(SUPPORTS.length)
    .default(['title', 'editor', 'thumbnail', 'revisions']),
  icon: z.string().max(40).nullable().optional(),
});
export type PostTypeInput = z.infer<typeof PostTypeInput>;

export const TaxonomyInput = z.object({
  name,
  labelSingular: label,
  labelPlural: label,
  hierarchical: z.boolean().default(false),
  public: z.boolean().default(true),
  rewriteBase: RewriteBase.refine((v) => v.length > 0, 'taxonomies need a URL base'),
  objectTypes: z.array(name).min(1).max(20),
});
export type TaxonomyInput = z.infer<typeof TaxonomyInput>;

// ───────────── custom fields ─────────────
const fieldBase = {
  name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'lowercase letters, numbers, underscores'),
  label: z.string().trim().min(1).max(100),
  required: z.boolean().default(false),
  instructions: z.string().max(500).optional(),
};
const option = z.object({ value: z.string().min(1).max(100), label: z.string().min(1).max(100) });

export const FieldDef = z.discriminatedUnion('type', [
  z.object({
    ...fieldBase,
    type: z.literal('text'),
    maxLength: z.number().int().min(1).max(10_000).optional(),
  }),
  z.object({
    ...fieldBase,
    type: z.literal('textarea'),
    maxLength: z.number().int().min(1).max(65_535).optional(),
  }),
  z.object({
    ...fieldBase,
    type: z.literal('number'),
    min: z.number().optional(),
    max: z.number().optional(),
    integer: z.boolean().default(false),
  }),
  z.object({ ...fieldBase, type: z.literal('url') }),
  z.object({ ...fieldBase, type: z.literal('email') }),
  z.object({
    ...fieldBase,
    type: z.literal('select'),
    options: z.array(option).min(1).max(200),
    multiple: z.boolean().default(false),
  }),
  z.object({ ...fieldBase, type: z.literal('checkbox') }),
  z.object({ ...fieldBase, type: z.literal('date') }),
  z.object({ ...fieldBase, type: z.literal('datetime') }),
  z.object({ ...fieldBase, type: z.literal('color') }),
  z.object({ ...fieldBase, type: z.literal('image') }),
  z.object({
    ...fieldBase,
    type: z.literal('relationship'),
    postTypes: z.array(name).min(1).max(10),
    max: z.number().int().min(1).max(50).default(10),
  }),
]);
export type FieldDef = z.infer<typeof FieldDef>;

export const FieldGroupInput = z
  .object({
    title: z.string().trim().min(1).max(100),
    location: z.object({ postTypes: z.array(name).min(1).max(20) }),
    fields: z.array(FieldDef).min(1).max(100),
    position: z.number().int().default(0),
    active: z.boolean().default(true),
  })
  .refine((g) => new Set(g.fields.map((f) => f.name)).size === g.fields.length, 'field names must be unique');
export type FieldGroupInput = z.infer<typeof FieldGroupInput>;

/** Free-form meta keys; "_" prefix is reserved for internal keys. */
export const META_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,99}$/;

export type FieldErrors = Record<string, string>;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

/**
 * Validates and normalizes post meta against the field groups that apply to a post type.
 * Values are strings on the wire and in post_meta; multi-values are JSON arrays.
 * Returns normalized values for every key in `meta` (free keys pass through after key validation).
 * Relationship/image ids are checked for shape here; the DAL checks they belong to the same site.
 */
export function validateMeta(
  fields: FieldDef[],
  meta: Record<string, string>,
  opts: { requireAll?: boolean } = {},
): { values: Record<string, string>; errors: FieldErrors } {
  const byName = new Map(fields.map((f) => [f.name, f]));
  const values: Record<string, string> = {};
  const errors: FieldErrors = {};

  for (const [key, raw] of Object.entries(meta)) {
    const f = byName.get(key);
    if (!f) {
      if (!META_KEY_RE.test(key)) errors[key] = 'invalid meta key';
      else values[key] = raw;
      continue;
    }
    const v = raw.trim();
    if (v === '') {
      if (f.required) errors[key] = `${f.label} is required`;
      else values[key] = '';
      continue;
    }
    const err = checkField(f, v);
    if (typeof err === 'string') errors[key] = err;
    else values[key] = err.value;
  }
  if (opts.requireAll) {
    for (const f of fields) if (f.required && !(f.name in meta)) errors[f.name] = `${f.label} is required`;
  }
  return { values, errors };
}

function checkField(f: FieldDef, v: string): string | { value: string } {
  switch (f.type) {
    case 'text':
    case 'textarea':
      return f.maxLength && v.length > f.maxLength ? `max ${f.maxLength} characters` : { value: v };
    case 'number': {
      const n = Number(v);
      if (!Number.isFinite(n)) return 'must be a number';
      if (f.integer && !Number.isInteger(n)) return 'must be a whole number';
      if (f.min !== undefined && n < f.min) return `must be ≥ ${f.min}`;
      if (f.max !== undefined && n > f.max) return `must be ≤ ${f.max}`;
      return { value: String(n) };
    }
    case 'url':
      try {
        const u = new URL(v);
        return u.protocol === 'http:' || u.protocol === 'https:'
          ? { value: u.toString() }
          : 'must be an http(s) URL';
      } catch {
        return 'must be a URL';
      }
    case 'email':
      return EMAIL.test(v) ? { value: v.toLowerCase() } : 'must be an email address';
    case 'select': {
      const allowed = new Set(f.options.map((o) => o.value));
      if (f.multiple) {
        let arr: unknown;
        try {
          arr = JSON.parse(v);
        } catch {
          return 'must be a JSON array';
        }
        if (!Array.isArray(arr) || !arr.every((x) => typeof x === 'string' && allowed.has(x)))
          return 'invalid option';
        return { value: JSON.stringify([...new Set(arr as string[])]) };
      }
      return allowed.has(v) ? { value: v } : 'invalid option';
    }
    case 'checkbox':
      return v === '1' || v === 'true'
        ? { value: '1' }
        : v === '0' || v === 'false'
          ? { value: '0' }
          : 'must be true or false';
    case 'date':
      return ISO_DATE.test(v) && !Number.isNaN(Date.parse(v)) ? { value: v } : 'must be YYYY-MM-DD';
    case 'datetime':
      return ISO_DATETIME.test(v) && !Number.isNaN(Date.parse(v)) ? { value: v } : 'must be YYYY-MM-DDTHH:MM';
    case 'color':
      return /^#[0-9a-f]{6}$/i.test(v) ? { value: v.toLowerCase() } : 'must be a #rrggbb color';
    case 'image':
      return /^[1-9]\d{0,14}$/.test(v) ? { value: v } : 'must be a media id';
    case 'relationship': {
      let arr: unknown;
      try {
        arr = JSON.parse(v);
      } catch {
        return 'must be a JSON array of post ids';
      }
      if (!Array.isArray(arr) || !arr.every((x) => Number.isSafeInteger(x) && x > 0))
        return 'must be post ids';
      if (arr.length > f.max) return `at most ${f.max} items`;
      return { value: JSON.stringify([...new Set(arr as number[])]) };
    }
  }
}

/** Media/post ids referenced by field values (for same-site checks). */
export function referencedIds(fields: FieldDef[], values: Record<string, string>) {
  const media: number[] = [];
  const posts: number[] = [];
  for (const f of fields) {
    const v = values[f.name];
    if (!v) continue;
    if (f.type === 'image') media.push(Number(v));
    if (f.type === 'relationship') posts.push(...(JSON.parse(v) as number[]));
  }
  return { media, posts };
}
