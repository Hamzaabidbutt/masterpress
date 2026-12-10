-- masterPress content schema. Lives in each site's shard (v1: same DB as control).
-- RULE: every table has site_id, and every index / WITHOUT ROWID primary key starts with site_id,
-- except the cron-only indexes in CRON_INDEX_ALLOWLIST (posts_sched, posts_trashed, links_due, render_queue_age).
-- Enforced by tests/worker/schema.test.ts.

CREATE TABLE authors (
  site_id         INTEGER NOT NULL,
  user_id         INTEGER NOT NULL,
  author_slug     TEXT NOT NULL,
  display_name    TEXT NOT NULL,
  bio             TEXT,
  avatar_media_id INTEGER,
  social          TEXT CHECK (social IS NULL OR json_valid(social)),
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (site_id, user_id)
) WITHOUT ROWID;
CREATE UNIQUE INDEX authors_slug ON authors(site_id, author_slug);

CREATE TABLE settings (
  site_id    INTEGER NOT NULL,
  key        TEXT NOT NULL,
  value      TEXT NOT NULL CHECK (json_valid(value)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (site_id, key)
) WITHOUT ROWID;

CREATE TABLE post_types (
  site_id        INTEGER NOT NULL,
  name           TEXT NOT NULL,
  label_singular TEXT NOT NULL,
  label_plural   TEXT NOT NULL,
  hierarchical   INTEGER NOT NULL DEFAULT 0,
  public         INTEGER NOT NULL DEFAULT 1,
  has_archive    INTEGER NOT NULL DEFAULT 1,
  rewrite_base   TEXT NOT NULL,
  supports       TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(supports)),
  icon           TEXT,
  PRIMARY KEY (site_id, name)
) WITHOUT ROWID;

CREATE TABLE taxonomies (
  site_id        INTEGER NOT NULL,
  name           TEXT NOT NULL,
  label_singular TEXT NOT NULL,
  label_plural   TEXT NOT NULL,
  hierarchical   INTEGER NOT NULL DEFAULT 0,
  public         INTEGER NOT NULL DEFAULT 1,
  rewrite_base   TEXT NOT NULL,
  object_types   TEXT NOT NULL DEFAULT '["post"]' CHECK (json_valid(object_types)),
  PRIMARY KEY (site_id, name)
) WITHOUT ROWID;

CREATE TABLE field_groups (
  id       INTEGER PRIMARY KEY,
  site_id  INTEGER NOT NULL,
  title    TEXT NOT NULL,
  location TEXT NOT NULL CHECK (json_valid(location)),
  fields   TEXT NOT NULL CHECK (json_valid(fields)),
  position INTEGER NOT NULL DEFAULT 0,
  active   INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX field_groups_site ON field_groups(site_id, active, position);

CREATE TABLE posts (
  id                  INTEGER PRIMARY KEY,
  site_id             INTEGER NOT NULL,
  type                TEXT NOT NULL DEFAULT 'post',
  status              TEXT NOT NULL DEFAULT 'draft'
                      CHECK (status IN ('draft','pending','scheduled','published','private','trash')),
  slug                TEXT NOT NULL,
  path                TEXT,
  parent_id           INTEGER,
  menu_order          INTEGER NOT NULL DEFAULT 0,
  title               TEXT NOT NULL DEFAULT '',
  excerpt             TEXT,
  content             TEXT NOT NULL DEFAULT '{"type":"doc","content":[]}',
  content_html        TEXT,
  content_text        TEXT,
  word_count          INTEGER NOT NULL DEFAULT 0,
  author_id           INTEGER NOT NULL,
  featured_media_id   INTEGER,
  template            TEXT,
  locale              TEXT,
  translation_group   INTEGER,
  comment_status      TEXT NOT NULL DEFAULT 'closed' CHECK (comment_status IN ('open','closed')),
  comment_count       INTEGER NOT NULL DEFAULT 0,
  published_at        INTEGER,
  scheduled_for       INTEGER,
  trashed_at          INTEGER,
  status_before_trash TEXT,
  lock_user_id        INTEGER,
  lock_expires_at     INTEGER,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE UNIQUE INDEX posts_path ON posts(site_id, path) WHERE path IS NOT NULL;
CREATE UNIQUE INDEX posts_slug ON posts(site_id, type, IFNULL(parent_id, 0), IFNULL(locale, ''), slug);
CREATE INDEX posts_public  ON posts(site_id, type, status, published_at DESC);
CREATE INDEX posts_admin   ON posts(site_id, type, status, updated_at DESC);
CREATE INDEX posts_author  ON posts(site_id, author_id, status, published_at DESC);
CREATE INDEX posts_tree    ON posts(site_id, parent_id, menu_order);
CREATE INDEX posts_i18n    ON posts(site_id, translation_group) WHERE translation_group IS NOT NULL;
CREATE INDEX posts_sched   ON posts(scheduled_for) WHERE status = 'scheduled';
CREATE INDEX posts_trashed ON posts(trashed_at) WHERE status = 'trash';

CREATE TABLE post_meta (
  site_id    INTEGER NOT NULL,
  post_id    INTEGER NOT NULL,
  meta_key   TEXT NOT NULL,
  meta_value TEXT,
  PRIMARY KEY (site_id, post_id, meta_key)
) WITHOUT ROWID;
CREATE INDEX post_meta_key ON post_meta(site_id, meta_key, meta_value);

CREATE TABLE post_revisions (
  id         INTEGER PRIMARY KEY,
  site_id    INTEGER NOT NULL,
  post_id    INTEGER NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'revision' CHECK (kind IN ('revision','autosave')),
  author_id  INTEGER NOT NULL,
  title      TEXT,
  excerpt    TEXT,
  content    TEXT NOT NULL,
  seo        TEXT,
  meta       TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX revisions_post ON post_revisions(site_id, post_id, created_at DESC);
CREATE UNIQUE INDEX revisions_autosave ON post_revisions(site_id, post_id, author_id) WHERE kind = 'autosave';

CREATE TABLE terms (
  id          INTEGER PRIMARY KEY,
  site_id     INTEGER NOT NULL,
  taxonomy    TEXT NOT NULL,
  name        TEXT NOT NULL,
  slug        TEXT NOT NULL,
  parent_id   INTEGER,
  description TEXT,
  path        TEXT NOT NULL,
  post_count  INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX terms_slug ON terms(site_id, taxonomy, slug);
CREATE UNIQUE INDEX terms_path ON terms(site_id, path);
CREATE INDEX terms_tree ON terms(site_id, taxonomy, parent_id);

CREATE TABLE post_terms (
  site_id   INTEGER NOT NULL,
  term_id   INTEGER NOT NULL,
  post_id   INTEGER NOT NULL,
  is_public INTEGER NOT NULL DEFAULT 0,
  sort_at   INTEGER,
  PRIMARY KEY (site_id, term_id, post_id)
) WITHOUT ROWID;
CREATE INDEX post_terms_archive ON post_terms(site_id, term_id, is_public, sort_at DESC);
CREATE INDEX post_terms_post    ON post_terms(site_id, post_id, term_id);

CREATE TABLE media (
  id          INTEGER PRIMARY KEY,
  site_id     INTEGER NOT NULL,
  storage_key TEXT NOT NULL,
  filename    TEXT NOT NULL,
  mime        TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('image','video','audio','file')),
  width       INTEGER,
  height      INTEGER,
  bytes       INTEGER NOT NULL,
  variants    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(variants)),
  lqip        TEXT,
  alt         TEXT,
  caption     TEXT,
  title       TEXT,
  credit      TEXT,
  uploaded_by INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX media_recent ON media(site_id, created_at DESC);
CREATE INDEX media_kind   ON media(site_id, kind, created_at DESC);

CREATE TABLE menus (
  id         INTEGER PRIMARY KEY,
  site_id    INTEGER NOT NULL,
  name       TEXT NOT NULL,
  location   TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX menus_site ON menus(site_id, name);
CREATE UNIQUE INDEX menus_location ON menus(site_id, location) WHERE location IS NOT NULL;

CREATE TABLE menu_items (
  id        INTEGER PRIMARY KEY,
  site_id   INTEGER NOT NULL,
  menu_id   INTEGER NOT NULL,
  parent_id INTEGER,
  position  INTEGER NOT NULL,
  kind      TEXT NOT NULL CHECK (kind IN ('custom','post','term','archive','home')),
  object_id INTEGER,
  label     TEXT,
  url       TEXT,
  target    TEXT,
  rel       TEXT,
  css_class TEXT
);
CREATE INDEX menu_items_tree ON menu_items(site_id, menu_id, parent_id, position);

CREATE TABLE theme_parts (
  id         INTEGER PRIMARY KEY,
  site_id    INTEGER NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('header','footer','sidebar','hook')),
  name       TEXT NOT NULL,
  data       TEXT NOT NULL CHECK (json_valid(data)),
  conditions TEXT NOT NULL DEFAULT '{"all":true}' CHECK (json_valid(conditions)),
  hook       TEXT,
  priority   INTEGER NOT NULL DEFAULT 10,
  active     INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);
CREATE INDEX theme_parts_kind ON theme_parts(site_id, kind, active, priority);

CREATE TABLE redirects (
  id          INTEGER PRIMARY KEY,
  site_id     INTEGER NOT NULL,
  source      TEXT NOT NULL,
  match       TEXT NOT NULL DEFAULT 'exact' CHECK (match IN ('exact','prefix','regex')),
  target      TEXT,
  status      INTEGER NOT NULL DEFAULT 301 CHECK (status IN (301,302,307,308,410)),
  origin      TEXT NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual','slug_change','import','404')),
  active      INTEGER NOT NULL DEFAULT 1,
  hits        INTEGER NOT NULL DEFAULT 0,
  last_hit_at INTEGER,
  note        TEXT,
  created_by  INTEGER,
  created_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX redirects_exact ON redirects(site_id, source) WHERE match = 'exact';
CREATE INDEX redirects_site ON redirects(site_id, active, match);

CREATE TABLE not_found_log (
  site_id       INTEGER NOT NULL,
  path          TEXT NOT NULL,
  hits          INTEGER NOT NULL DEFAULT 1,
  first_seen    INTEGER NOT NULL,
  last_seen     INTEGER NOT NULL,
  last_referrer TEXT,
  redirect_id   INTEGER,
  PRIMARY KEY (site_id, path)
) WITHOUT ROWID;
CREATE INDEX nf_top    ON not_found_log(site_id, hits DESC);
CREATE INDEX nf_recent ON not_found_log(site_id, last_seen DESC);

CREATE TABLE seo_meta (
  site_id          INTEGER NOT NULL,
  object_type      TEXT NOT NULL CHECK (object_type IN ('post','term','author','archive','home','search')),
  object_id        INTEGER NOT NULL DEFAULT 0,
  title            TEXT,
  description      TEXT,
  focus_keywords   TEXT,
  canonical        TEXT,
  robots           TEXT,
  og               TEXT,
  twitter          TEXT,
  breadcrumb_title TEXT,
  primary_term_id  INTEGER,
  cornerstone      INTEGER NOT NULL DEFAULT 0,
  schema_type      TEXT,
  analysis         TEXT,
  updated_at       INTEGER NOT NULL,
  PRIMARY KEY (site_id, object_type, object_id)
) WITHOUT ROWID;

CREATE TABLE schema_blocks (
  id          INTEGER PRIMARY KEY,
  site_id     INTEGER NOT NULL,
  scope       TEXT NOT NULL CHECK (scope IN ('site','post','post_type','term')),
  target      TEXT,
  schema_type TEXT NOT NULL,
  data        TEXT NOT NULL CHECK (json_valid(data)),
  active      INTEGER NOT NULL DEFAULT 1,
  position    INTEGER NOT NULL DEFAULT 0,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX schema_blocks_target ON schema_blocks(site_id, scope, target);

CREATE TABLE comments (
  id                INTEGER PRIMARY KEY,
  site_id           INTEGER NOT NULL,
  post_id           INTEGER NOT NULL,
  parent_id         INTEGER,
  author_name       TEXT NOT NULL,
  author_email_hash TEXT,
  author_url        TEXT,
  user_id           INTEGER,
  body              TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','spam','trash')),
  ip_hash           TEXT,
  created_at        INTEGER NOT NULL
);
CREATE INDEX comments_post  ON comments(site_id, post_id, status, created_at);
CREATE INDEX comments_queue ON comments(site_id, status, created_at DESC);

CREATE TABLE links (
  site_id       INTEGER NOT NULL,
  post_id       INTEGER NOT NULL,
  url_hash      TEXT NOT NULL,
  url           TEXT NOT NULL,
  is_internal   INTEGER NOT NULL,
  http_status   INTEGER,
  error         TEXT,
  checked_at    INTEGER,
  next_check_at INTEGER NOT NULL,
  PRIMARY KEY (site_id, post_id, url_hash)
) WITHOUT ROWID;
CREATE INDEX links_due    ON links(next_check_at);
CREATE INDEX links_broken ON links(site_id, http_status);

CREATE TABLE render_queue (
  site_id     INTEGER NOT NULL,
  task        TEXT NOT NULL,
  enqueued_at INTEGER NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, task)
) WITHOUT ROWID;
CREATE INDEX render_queue_age ON render_queue(enqueued_at);

CREATE TABLE indexnow_queue (
  site_id     INTEGER NOT NULL,
  url         TEXT NOT NULL,
  enqueued_at INTEGER NOT NULL,
  PRIMARY KEY (site_id, url)
) WITHOUT ROWID;

CREATE TABLE backups (
  id          INTEGER PRIMARY KEY,
  site_id     INTEGER NOT NULL,
  r2_prefix   TEXT NOT NULL,
  status      TEXT NOT NULL,
  cursor      TEXT,
  bytes       INTEGER NOT NULL DEFAULT 0,
  started_at  INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX backups_site ON backups(site_id, started_at DESC);

CREATE TABLE imports (
  id          INTEGER PRIMARY KEY,
  site_id     INTEGER NOT NULL,
  source      TEXT NOT NULL DEFAULT 'wxr',
  status      TEXT NOT NULL,
  stats       TEXT,
  created_by  INTEGER,
  created_at  INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX imports_site ON imports(site_id, created_at DESC);
