-- WordPress import bookkeeping: which imported row came from which source object, so a re-run of the
-- same export (or a retried batch) never creates anything twice.
-- src: "<source host/path>#p<post id>" (posts and pages), "#a<attachment id>" (media), "#m<menu slug>" (menus).
CREATE TABLE import_map (
  site_id   INTEGER NOT NULL,
  src       TEXT NOT NULL,
  kind      TEXT NOT NULL CHECK (kind IN ('post', 'media', 'menu')),
  object_id INTEGER NOT NULL,
  import_id INTEGER,
  PRIMARY KEY (site_id, src)
) WITHOUT ROWID;
