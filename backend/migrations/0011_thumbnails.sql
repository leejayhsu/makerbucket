CREATE VIEW card_geometry AS
SELECT f.model_id, f.id AS file_id
FROM models m
JOIN files f ON f.id = (
    SELECT part.id FROM files part
    WHERE part.model_id = m.id AND (
        lower(part.name) GLOB '*.stl' OR lower(part.name) GLOB '*.3mf'
        OR lower(part.name) GLOB '*.step' OR lower(part.name) GLOB '*.stp'
    )
    ORDER BY part.position LIMIT 1
)
WHERE f.size <= 24 * 1024 * 1024;

CREATE TABLE thumbnails (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    model_id TEXT NOT NULL UNIQUE REFERENCES models(id) ON DELETE CASCADE,
    file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    finished INTEGER NOT NULL DEFAULT 0 CHECK (finished IN (0, 1)),
    png BLOB CHECK (png IS NULL OR (finished = 1 AND length(png) <= 262144))
) STRICT;

CREATE INDEX thumbnails_pending ON thumbnails(id) WHERE finished = 0;
CREATE INDEX thumbnails_file ON thumbnails(file_id);

INSERT INTO thumbnails (model_id, file_id)
SELECT model_id, file_id FROM card_geometry ORDER BY file_id;
