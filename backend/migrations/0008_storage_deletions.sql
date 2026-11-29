CREATE TABLE pending_storage_deletions (
    path TEXT PRIMARY KEY NOT NULL,
    is_directory INTEGER NOT NULL CHECK (is_directory IN (0, 1))
) STRICT, WITHOUT ROWID;

INSERT INTO pending_storage_deletions (path, is_directory)
SELECT model_id, 1 FROM pending_model_deletions;

DROP TABLE pending_model_deletions;
