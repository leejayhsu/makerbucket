CREATE TABLE categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE
) STRICT;

ALTER TABLE models ADD COLUMN category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL;
CREATE INDEX models_by_category ON models (category_id);

CREATE TRIGGER category_delete_model_revisions BEFORE DELETE ON categories
BEGIN
    UPDATE models SET revision = revision + 1 WHERE category_id = OLD.id;
END;
