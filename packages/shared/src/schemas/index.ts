import * as z from 'zod';
import { SCHEMA_TYPES } from '../seo/settings';

export const ROLES = ['admin', 'editor', 'author', 'contributor'] as const;
export const Role = z.enum(ROLES);
export type Role = z.infer<typeof Role>;

export const POST_STATUSES = ['draft', 'pending', 'scheduled', 'published', 'private', 'trash'] as const;
export const PostStatus = z.enum(POST_STATUSES);

const slug = z
  .string()
  .min(1)
  .max(200)
  .regex(
    /^[\p{Ll}\p{Lo}\p{N}]+(?:-[\p{Ll}\p{Lo}\p{N}]+)*$/u,
    'lowercase letters, numbers and single hyphens',
  );

export const Hostname = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))*$/, 'invalid hostname');

export const Locale = z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/, 'BCP 47 language like "en" or "pt-BR"');

export const SiteCreate = z.object({
  name: z.string().trim().min(1).max(120),
  handle: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/, '2–31 chars, lowercase, starts with a letter'),
  locale: Locale.default('en'),
  timezone: z.string().min(1).max(64).default('UTC'),
  theme: z.literal('atlas').default('atlas'),
  primaryHostname: Hostname.optional(),
  /** Content database binding for the new site (DB, DB_2…DB_10); default DB. Cannot change later. */
  shard: z
    .string()
    .regex(/^DB(_([2-9]|10))?$/, 'DB or DB_2…DB_10')
    .default('DB'),
});
export type SiteCreate = z.infer<typeof SiteCreate>;

export const SiteUpdate = SiteCreate.omit({ handle: true, primaryHostname: true, shard: true })
  .partial()
  .extend({ status: z.enum(['active', 'maintenance', 'archived']).optional() });

export const DomainCreate = z.object({
  hostname: Hostname,
  isPrimary: z.boolean().default(false),
  kind: z.enum(['custom', 'workers_dev', 'alias']).default('custom'),
});

export const InviteCreate = z
  .object({
    email: z.email().max(254),
    siteId: z.number().int().positive().optional(),
    role: Role.optional(),
    isSuperadmin: z.boolean().default(false),
  })
  .refine((v) => v.isSuperadmin || (v.siteId !== undefined && v.role !== undefined), {
    message: 'Non-superadmin invites need siteId and role',
  });

export const MembershipSet = z.object({ userId: z.number().int().positive(), role: Role });

export const RobotsDirectives = z.object({
  index: z.boolean().default(true),
  follow: z.boolean().default(true),
  maxSnippet: z.number().int().min(-1).optional(),
  maxImagePreview: z.enum(['none', 'standard', 'large']).optional(),
  maxVideoPreview: z.number().int().min(-1).optional(),
  noarchive: z.boolean().optional(),
});

const SocialOverride = z.object({
  title: z.string().max(200).optional(),
  description: z.string().max(500).optional(),
  imageId: z.number().int().positive().nullable().optional(),
});

export const SeoInput = z.object({
  title: z.string().max(300).optional(),
  description: z.string().max(500).optional(),
  focusKeywords: z.array(z.string().max(100)).max(5).optional(),
  canonical: z.url().max(2048).optional(),
  robots: RobotsDirectives.optional(),
  schemaType: z.enum(SCHEMA_TYPES).optional(),
  /** Social overrides (falls back to the SEO title/description and featured image). */
  og: SocialOverride.optional(),
  twitter: SocialOverride.omit({ imageId: true }).optional(),
  breadcrumbTitle: z.string().max(120).optional(),
  cornerstone: z.boolean().optional(),
  primaryTermId: z.number().int().positive().optional(),
  analysis: z.record(z.string(), z.unknown()).optional(),
});
export type SeoInput = z.infer<typeof SeoInput>;

/**
 * Post save ENVELOPE. `content` is deliberately `unknown` here: the content tree is validated by the
 * single-pass walker (packages/shared/blocks), not by Zod, to keep the save path inside 10 ms CPU.
 */
export const PostSave = z.object({
  type: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,31}$/)
    .default('post'),
  title: z.string().max(500),
  slug: slug.optional(),
  status: PostStatus.default('draft'),
  excerpt: z.string().max(2000).optional(),
  content: z.unknown(),
  parentId: z.number().int().positive().nullable().optional(),
  menuOrder: z.number().int().default(0),
  authorId: z.number().int().positive().optional(),
  featuredMediaId: z.number().int().positive().nullable().optional(),
  template: z.string().max(60).nullable().optional(),
  locale: Locale.nullable().optional(),
  translationGroup: z.number().int().positive().nullable().optional(),
  commentStatus: z.enum(['open', 'closed']).optional(),
  publishedAt: z.number().int().positive().nullable().optional(),
  scheduledFor: z.number().int().positive().nullable().optional(),
  termIds: z.array(z.number().int().positive()).max(200).default([]),
  meta: z.record(z.string().max(100), z.string().max(65_535)).optional(),
  seo: SeoInput.optional(),
  /** Optimistic concurrency: the updated_at the editor loaded. */
  baseUpdatedAt: z.number().int().optional(),
});
export type PostSave = z.infer<typeof PostSave>;

export * from './site';
