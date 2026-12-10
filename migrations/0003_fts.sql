-- Full-text search over published posts, one table for all sites.
-- rowid = posts.id. The `scope` column holds tokens like "s12 tpost" so a query is always
-- constrained to one site: posts_fts MATCH 'scope:s12 AND (title:foo* OR body:foo*)'.
-- Contentless (no duplicate text storage); rows are written by the DAL in the same batch as the post.
CREATE VIRTUAL TABLE posts_fts USING fts5(
  scope,
  title,
  body,
  content = '',
  contentless_delete = 1,
  tokenize = 'porter unicode61 remove_diacritics 2',
  prefix = '2 3'
);
