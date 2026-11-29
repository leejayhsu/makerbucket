-- Download URLs must never start pointing at a different original after deletion.
CREATE TABLE files_with_stable_ids (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position >= 0),
    name TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size > 0),
    storage_path TEXT,
    UNIQUE (model_id, position)
) STRICT;

INSERT INTO files_with_stable_ids (id, model_id, position, name, size, storage_path)
SELECT id, model_id, position, name, size, storage_path FROM files;

DROP TABLE files;
ALTER TABLE files_with_stable_ids RENAME TO files;

CREATE TABLE pending_model_deletions (
    model_id TEXT PRIMARY KEY NOT NULL
) STRICT, WITHOUT ROWID;
