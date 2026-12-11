-- Phase 5 backups. The export pages through each table by its immutable key within one site
-- (WHERE site_id = ? AND id > ? ORDER BY id), which needs an index whose order after site_id IS the key.
-- Tables keyed (site_id, …) already have it as their primary key; the id-keyed tables get one here.
-- These indexes are only written on insert/delete (site_id and id never change).
CREATE INDEX field_groups_site_id   ON field_groups(site_id, id);
CREATE INDEX posts_site_id          ON posts(site_id, id);
CREATE INDEX post_revisions_site_id ON post_revisions(site_id, id);
CREATE INDEX terms_site_id          ON terms(site_id, id);
CREATE INDEX media_site_id          ON media(site_id, id);
CREATE INDEX menus_site_id          ON menus(site_id, id);
CREATE INDEX menu_items_site_id     ON menu_items(site_id, id);
CREATE INDEX theme_parts_site_id    ON theme_parts(site_id, id);
CREATE INDEX redirects_site_id      ON redirects(site_id, id);
CREATE INDEX schema_blocks_site_id  ON schema_blocks(site_id, id);
CREATE INDEX comments_site_id       ON comments(site_id, id);

-- Cron-only (CRON_INDEX_ALLOWLIST): the oldest unfinished backup across sites, probed every tick.
CREATE INDEX backups_running ON backups(started_at) WHERE status = 'running';
