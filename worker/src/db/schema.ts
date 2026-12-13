/**
 * Drizzle mirror of migrations/*.sql for typed queries.
 * The SQL migrations are the source of truth (partial/expression indexes, WITHOUT ROWID, FTS5 aren't
 * expressible here); tests/worker/schema.test.ts checks that every column declared here exists in the DB.
 */
import { blob, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

// ───────────────────────────── control DB ─────────────────────────────

export const sites = sqliteTable('sites', {
  id: integer('id').primaryKey(),
  handle: text('handle').notNull(),
  name: text('name').notNull(),
  status: text('status', { enum: ['active', 'maintenance', 'archived'] })
    .notNull()
    .default('active'),
  shard: text('shard').notNull().default('DB'),
  theme: text('theme').notNull().default('atlas'),
  locale: text('locale').notNull().default('en'),
  timezone: text('timezone').notNull().default('UTC'),
  contentVersion: integer('content_version').notNull().default(1),
  listingVersions: text('listing_versions').notNull().default('{"_all":1}'),
  renderGeneration: integer('render_generation').notNull().default(1),
  configVersion: integer('config_version').notNull().default(1),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  deletedAt: integer('deleted_at'),
});

export const domains = sqliteTable('domains', {
  id: integer('id').primaryKey(),
  siteId: integer('site_id').notNull(),
  hostname: text('hostname').notNull(),
  isPrimary: integer('is_primary', { mode: 'boolean' }).notNull().default(false),
  kind: text('kind', { enum: ['custom', 'workers_dev', 'alias'] })
    .notNull()
    .default('custom'),
  cfDomainId: text('cf_domain_id'),
  status: text('status', { enum: ['pending', 'active', 'error'] })
    .notNull()
    .default('pending'),
  createdAt: integer('created_at').notNull(),
});

export const users = sqliteTable('users', {
  id: integer('id').primaryKey(),
  email: text('email').notNull(),
  displayName: text('display_name').notNull(),
  isSuperadmin: integer('is_superadmin', { mode: 'boolean' }).notNull().default(false),
  status: text('status', { enum: ['active', 'disabled'] })
    .notNull()
    .default('active'),
  createdAt: integer('created_at').notNull(),
  lastLoginAt: integer('last_login_at'),
  passwordHash: text('password_hash'),
  passwordChangedAt: integer('password_changed_at'),
});

export const passkeys = sqliteTable('passkeys', {
  id: text('id').primaryKey(),
  userId: integer('user_id').notNull(),
  publicKey: blob('public_key', { mode: 'buffer' }).notNull(),
  signCount: integer('sign_count').notNull().default(0),
  transports: text('transports'),
  aaguid: text('aaguid'),
  backedUp: integer('backed_up', { mode: 'boolean' }).notNull().default(false),
  nickname: text('nickname'),
  createdAt: integer('created_at').notNull(),
  lastUsedAt: integer('last_used_at'),
});

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  userId: integer('user_id').notNull(),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
  lastSeenAt: integer('last_seen_at').notNull(),
  ipHash: text('ip_hash'),
  userAgent: text('user_agent'),
});

export const invites = sqliteTable('invites', {
  tokenHash: text('token_hash').primaryKey(),
  email: text('email').notNull(),
  siteId: integer('site_id'),
  role: text('role', { enum: ['admin', 'editor', 'author', 'contributor'] }),
  isSuperadmin: integer('is_superadmin', { mode: 'boolean' }).notNull().default(false),
  createdBy: integer('created_by'),
  expiresAt: integer('expires_at').notNull(),
  usedAt: integer('used_at'),
});

export const memberships = sqliteTable(
  'memberships',
  {
    siteId: integer('site_id').notNull(),
    userId: integer('user_id').notNull(),
    role: text('role', { enum: ['admin', 'editor', 'author', 'contributor'] }).notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.userId] })],
);

export const authThrottle = sqliteTable('auth_throttle', {
  key: text('key').primaryKey(),
  windowStart: integer('window_start').notNull(),
  attempts: integer('attempts').notNull(),
});

export const auditLog = sqliteTable('audit_log', {
  id: integer('id').primaryKey(),
  siteId: integer('site_id'),
  userId: integer('user_id'),
  action: text('action').notNull(),
  entityType: text('entity_type'),
  entityId: text('entity_id'),
  meta: text('meta'),
  ipHash: text('ip_hash'),
  createdAt: integer('created_at').notNull(),
});

export const usageDaily = sqliteTable(
  'usage_daily',
  {
    day: text('day').notNull(),
    metric: text('metric').notNull(),
    value: integer('value').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.day, t.metric] })],
);

export const jobs = sqliteTable('jobs', {
  name: text('name').primaryKey(),
  state: text('state'),
  lockedUntil: integer('locked_until'),
  updatedAt: integer('updated_at').notNull(),
});

// ───────────────────────────── content (per shard) ─────────────────────────────

export const authors = sqliteTable(
  'authors',
  {
    siteId: integer('site_id').notNull(),
    userId: integer('user_id').notNull(),
    authorSlug: text('author_slug').notNull(),
    displayName: text('display_name').notNull(),
    bio: text('bio'),
    avatarMediaId: integer('avatar_media_id'),
    social: text('social'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.userId] })],
);

export const settings = sqliteTable(
  'settings',
  {
    siteId: integer('site_id').notNull(),
    key: text('key').notNull(),
    value: text('value').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.key] })],
);

export const posts = sqliteTable('posts', {
  id: integer('id').primaryKey(),
  siteId: integer('site_id').notNull(),
  type: text('type').notNull().default('post'),
  status: text('status', { enum: ['draft', 'pending', 'scheduled', 'published', 'private', 'trash'] })
    .notNull()
    .default('draft'),
  slug: text('slug').notNull(),
  path: text('path'),
  parentId: integer('parent_id'),
  menuOrder: integer('menu_order').notNull().default(0),
  title: text('title').notNull().default(''),
  excerpt: text('excerpt'),
  content: text('content').notNull(),
  contentHtml: text('content_html'),
  contentText: text('content_text'),
  wordCount: integer('word_count').notNull().default(0),
  authorId: integer('author_id').notNull(),
  featuredMediaId: integer('featured_media_id'),
  template: text('template'),
  locale: text('locale'),
  translationGroup: integer('translation_group'),
  commentStatus: text('comment_status', { enum: ['open', 'closed'] })
    .notNull()
    .default('closed'),
  commentCount: integer('comment_count').notNull().default(0),
  publishedAt: integer('published_at'),
  scheduledFor: integer('scheduled_for'),
  trashedAt: integer('trashed_at'),
  statusBeforeTrash: text('status_before_trash'),
  lockUserId: integer('lock_user_id'),
  lockExpiresAt: integer('lock_expires_at'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const postMeta = sqliteTable(
  'post_meta',
  {
    siteId: integer('site_id').notNull(),
    postId: integer('post_id').notNull(),
    metaKey: text('meta_key').notNull(),
    metaValue: text('meta_value'),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.postId, t.metaKey] })],
);

export const postRevisions = sqliteTable('post_revisions', {
  id: integer('id').primaryKey(),
  siteId: integer('site_id').notNull(),
  postId: integer('post_id').notNull(),
  kind: text('kind', { enum: ['revision', 'autosave'] })
    .notNull()
    .default('revision'),
  authorId: integer('author_id').notNull(),
  title: text('title'),
  excerpt: text('excerpt'),
  content: text('content').notNull(),
  seo: text('seo'),
  meta: text('meta'),
  createdAt: integer('created_at').notNull(),
});

export const terms = sqliteTable('terms', {
  id: integer('id').primaryKey(),
  siteId: integer('site_id').notNull(),
  taxonomy: text('taxonomy').notNull(),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  parentId: integer('parent_id'),
  description: text('description'),
  path: text('path').notNull(),
  postCount: integer('post_count').notNull().default(0),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const postTerms = sqliteTable(
  'post_terms',
  {
    siteId: integer('site_id').notNull(),
    termId: integer('term_id').notNull(),
    postId: integer('post_id').notNull(),
    isPublic: integer('is_public', { mode: 'boolean' }).notNull().default(false),
    sortAt: integer('sort_at'),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.termId, t.postId] })],
);

export const media = sqliteTable('media', {
  id: integer('id').primaryKey(),
  siteId: integer('site_id').notNull(),
  storageKey: text('storage_key').notNull(),
  filename: text('filename').notNull(),
  mime: text('mime').notNull(),
  kind: text('kind', { enum: ['image', 'video', 'audio', 'file'] }).notNull(),
  width: integer('width'),
  height: integer('height'),
  bytes: integer('bytes').notNull(),
  variants: text('variants').notNull().default('[]'),
  lqip: text('lqip'),
  alt: text('alt'),
  caption: text('caption'),
  title: text('title'),
  credit: text('credit'),
  uploadedBy: integer('uploaded_by'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const seoMeta = sqliteTable(
  'seo_meta',
  {
    siteId: integer('site_id').notNull(),
    objectType: text('object_type', {
      enum: ['post', 'term', 'author', 'archive', 'home', 'search'],
    }).notNull(),
    objectId: integer('object_id').notNull().default(0),
    title: text('title'),
    description: text('description'),
    focusKeywords: text('focus_keywords'),
    canonical: text('canonical'),
    robots: text('robots'),
    og: text('og'),
    twitter: text('twitter'),
    breadcrumbTitle: text('breadcrumb_title'),
    primaryTermId: integer('primary_term_id'),
    cornerstone: integer('cornerstone', { mode: 'boolean' }).notNull().default(false),
    schemaType: text('schema_type'),
    analysis: text('analysis'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.objectType, t.objectId] })],
);

export const postTypes = sqliteTable(
  'post_types',
  {
    siteId: integer('site_id').notNull(),
    name: text('name').notNull(),
    labelSingular: text('label_singular').notNull(),
    labelPlural: text('label_plural').notNull(),
    hierarchical: integer('hierarchical', { mode: 'boolean' }).notNull().default(false),
    public: integer('public', { mode: 'boolean' }).notNull().default(true),
    hasArchive: integer('has_archive', { mode: 'boolean' }).notNull().default(true),
    rewriteBase: text('rewrite_base').notNull(),
    supports: text('supports').notNull().default('[]'),
    icon: text('icon'),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.name] })],
);

export const taxonomies = sqliteTable(
  'taxonomies',
  {
    siteId: integer('site_id').notNull(),
    name: text('name').notNull(),
    labelSingular: text('label_singular').notNull(),
    labelPlural: text('label_plural').notNull(),
    hierarchical: integer('hierarchical', { mode: 'boolean' }).notNull().default(false),
    public: integer('public', { mode: 'boolean' }).notNull().default(true),
    rewriteBase: text('rewrite_base').notNull(),
    objectTypes: text('object_types').notNull().default('["post"]'),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.name] })],
);

export const fieldGroups = sqliteTable('field_groups', {
  id: integer('id').primaryKey(),
  siteId: integer('site_id').notNull(),
  title: text('title').notNull(),
  location: text('location').notNull(),
  fields: text('fields').notNull(),
  position: integer('position').notNull().default(0),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
});

export const redirects = sqliteTable('redirects', {
  id: integer('id').primaryKey(),
  siteId: integer('site_id').notNull(),
  source: text('source').notNull(),
  match: text('match', { enum: ['exact', 'prefix', 'regex'] })
    .notNull()
    .default('exact'),
  target: text('target'),
  status: integer('status').notNull().default(301),
  origin: text('origin', { enum: ['manual', 'slug_change', 'import', '404'] })
    .notNull()
    .default('manual'),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  hits: integer('hits').notNull().default(0),
  lastHitAt: integer('last_hit_at'),
  note: text('note'),
  createdBy: integer('created_by'),
  createdAt: integer('created_at').notNull(),
});

export const schema = {
  sites,
  domains,
  users,
  passkeys,
  sessions,
  invites,
  memberships,
  authThrottle,
  auditLog,
  usageDaily,
  jobs,
  authors,
  settings,
  posts,
  postMeta,
  postRevisions,
  terms,
  postTerms,
  media,
  seoMeta,
  postTypes,
  taxonomies,
  fieldGroups,
  redirects,
};
