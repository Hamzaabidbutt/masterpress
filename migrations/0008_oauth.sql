-- OAuth 2.1 for AI tools connecting over MCP (docs/MCP.md). Control tables, in the primary database.
-- Only hashes of codes and tokens are stored. Timestamps are Unix seconds.

-- Apps that may ask for access. 'cimd': client_id is the https URL of the app's metadata document
-- (fetched and cached here). 'dcr': registered through /oauth/register (kept for older clients).
CREATE TABLE oauth_clients (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('cimd','dcr')),
  name          TEXT NOT NULL,
  uri           TEXT,
  redirect_uris TEXT NOT NULL CHECK (json_valid(redirect_uris)),
  auth_method   TEXT NOT NULL DEFAULT 'none' CHECK (auth_method IN ('none','client_secret_basic','client_secret_post')),
  secret_hash   TEXT,
  created_at    INTEGER NOT NULL,
  fetched_at    INTEGER
);
CREATE INDEX oauth_clients_created ON oauth_clients(created_at);

-- One row per approval on the consent page: what "Connected AI apps" lists and what revoking removes.
CREATE TABLE oauth_grants (
  id           INTEGER PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id    TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  scope        TEXT NOT NULL,
  resource     TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at   INTEGER
);
CREATE INDEX oauth_grants_user ON oauth_grants(user_id, created_at DESC);
CREATE INDEX oauth_grants_client ON oauth_grants(client_id);
CREATE INDEX oauth_grants_revoked ON oauth_grants(revoked_at);

CREATE TABLE oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  grant_id       INTEGER NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at     INTEGER NOT NULL,
  used_at        INTEGER
);
CREATE INDEX oauth_codes_grant ON oauth_codes(grant_id);
CREATE INDEX oauth_codes_expiry ON oauth_codes(expires_at);

CREATE TABLE oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  grant_id   INTEGER NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('access','refresh')),
  expires_at INTEGER NOT NULL,
  -- Refresh tokens: when it was exchanged. Presenting it again later means it leaked: the grant is revoked.
  used_at    INTEGER
);
CREATE INDEX oauth_tokens_grant ON oauth_tokens(grant_id);
CREATE INDEX oauth_tokens_expiry ON oauth_tokens(expires_at);
