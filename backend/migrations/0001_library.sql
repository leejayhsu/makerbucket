CREATE TABLE models (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE files (
    id INTEGER PRIMARY KEY,
    model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position >= 0),
    name TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size > 0),
    UNIQUE (model_id, position)
) STRICT;

CREATE INDEX models_newest ON models (created_at DESC, id DESC);
