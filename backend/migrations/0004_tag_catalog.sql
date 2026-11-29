CREATE TABLE tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE
) STRICT;

INSERT INTO tags (name) SELECT DISTINCT tag FROM model_tags;

CREATE TABLE model_tags_with_catalog (
    model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    tag TEXT NOT NULL REFERENCES tags(name) ON UPDATE CASCADE ON DELETE CASCADE,
    PRIMARY KEY (model_id, tag)
) STRICT, WITHOUT ROWID;

INSERT INTO model_tags_with_catalog (model_id, tag) SELECT model_id, tag FROM model_tags;
DROP TABLE model_tags;
ALTER TABLE model_tags_with_catalog RENAME TO model_tags;
CREATE INDEX model_tags_by_tag ON model_tags (tag, model_id);

-- Invalidate open model editors before the foreign key changes their tags.
CREATE TRIGGER tag_rename_model_revisions BEFORE UPDATE OF name ON tags
WHEN OLD.name <> NEW.name
BEGIN
    UPDATE models SET revision = revision + 1
    WHERE id IN (SELECT model_id FROM model_tags WHERE tag = OLD.name);
END;

CREATE TRIGGER tag_delete_model_revisions BEFORE DELETE ON tags
BEGIN
    UPDATE models SET revision = revision + 1
    WHERE id IN (SELECT model_id FROM model_tags WHERE tag = OLD.name);
END;
