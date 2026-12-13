-- Password sign-in (alongside passkeys). Format: pbkdf2-sha256$<iterations>$<salt b64url>$<hash b64url>.
-- NULL = the account has no password (passkey only). Never selected into API responses.
ALTER TABLE users ADD COLUMN password_hash TEXT;
ALTER TABLE users ADD COLUMN password_changed_at INTEGER;
