-- masterPress control schema. Lives in the primary D1 database (binding DB).
-- Global by design: these tables are not site-scoped content and are exempt from the site_id-first index rule.
-- Timestamps are Unix seconds.

CREATE TABLE sites (
  id                INTEGER PRIMARY KEY,
  handle            TEXT NOT NULL UNIQUE,
  name              TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','maintenance','archived')),
  shard             TEXT NOT NULL DEFAULT 'DB',
  theme             TEXT NOT NULL DEFAULT 'atlas',
  locale            TEXT NOT NULL DEFAULT 'en',
  timezone          TEXT NOT NULL DEFAULT 'UTC',
  content_version   INTEGER NOT NULL DEFAULT 1,
  listing_versions  TEXT NOT NULL DEFAULT '{"_all":1}' CHECK (json_valid(listing_versions)),
  render_generation INTEGER NOT NULL DEFAULT 1,
  config_version    INTEGER NOT NULL DEFAULT 1,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  deleted_at        INTEGER
);

CREATE TABLE domains (
  id           INTEGER PRIMARY KEY,
  site_id      INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  hostname     TEXT NOT NULL UNIQUE COLLATE NOCASE,
  is_primary   INTEGER NOT NULL DEFAULT 0,
  kind         TEXT NOT NULL DEFAULT 'custom' CHECK (kind IN ('custom','workers_dev','alias')),
  cf_domain_id TEXT,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','error')),
  created_at   INTEGER NOT NULL
);
CREATE INDEX domains_site ON domains(site_id);
CREATE UNIQUE INDEX domains_one_primary ON domains(site_id) WHERE is_primary = 1;

CREATE TABLE users (
  id            INTEGER PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name  TEXT NOT NULL,
  is_superadmin INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at    INTEGER NOT NULL,
  last_login_at INTEGER
);

CREATE TABLE passkeys (
  id           TEXT PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key   BLOB NOT NULL,
  sign_count   INTEGER NOT NULL DEFAULT 0,
  transports   TEXT,
  aaguid       TEXT,
  backed_up    INTEGER NOT NULL DEFAULT 0,
  nickname     TEXT,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX passkeys_user ON passkeys(user_id);

CREATE TABLE sessions (
  id           TEXT PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  ip_hash      TEXT,
  user_agent   TEXT
);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE INDEX sessions_expiry ON sessions(expires_at);

CREATE TABLE invites (
  token_hash    TEXT PRIMARY KEY,
  email         TEXT NOT NULL COLLATE NOCASE,
  site_id       INTEGER REFERENCES sites(id) ON DELETE CASCADE,
  role          TEXT CHECK (role IN ('admin','editor','author','contributor')),
  is_superadmin INTEGER NOT NULL DEFAULT 0,
  created_by    INTEGER,
  expires_at    INTEGER NOT NULL,
  used_at       INTEGER
);
CREATE INDEX invites_expiry ON invites(expires_at);

CREATE TABLE memberships (
  site_id    INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('admin','editor','author','contributor')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (site_id, user_id)
) WITHOUT ROWID;
CREATE INDEX memberships_user ON memberships(user_id);

CREATE TABLE auth_throttle (
  key          TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  attempts     INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE audit_log (
  id          INTEGER PRIMARY KEY,
  site_id     INTEGER,
  user_id     INTEGER,
  action      TEXT NOT NULL,
  entity_type TEXT,
  entity_id   TEXT,
  meta        TEXT CHECK (meta IS NULL OR json_valid(meta)),
  ip_hash     TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX audit_site ON audit_log(site_id, created_at DESC);
CREATE INDEX audit_user ON audit_log(user_id, created_at DESC);

CREATE TABLE usage_daily (
  day    TEXT NOT NULL,
  metric TEXT NOT NULL,
  value  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, metric)
) WITHOUT ROWID;

CREATE TABLE jobs (
  name         TEXT PRIMARY KEY,
  state        TEXT,
  locked_until INTEGER,
  updated_at   INTEGER NOT NULL
);
