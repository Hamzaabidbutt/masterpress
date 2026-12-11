-- Media → posts that show it as their featured image (media edits re-render exactly those pages).
CREATE INDEX posts_featured ON posts(site_id, featured_media_id) WHERE featured_media_id IS NOT NULL;
