-- Admin "All (except trash)" list per post type, newest first: keyset pagination without a sort.
-- posts_admin(site_id, type, status, updated_at) serves single-status tabs.
CREATE INDEX posts_recent ON posts(site_id, type, updated_at DESC);
