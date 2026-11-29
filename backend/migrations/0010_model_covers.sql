CREATE UNIQUE INDEX files_model_id_id ON files (model_id, id);

CREATE TABLE model_covers (
    model_id TEXT PRIMARY KEY NOT NULL,
    file_id INTEGER NOT NULL,
    FOREIGN KEY (model_id, file_id) REFERENCES files (model_id, id) ON DELETE CASCADE
) STRICT;
