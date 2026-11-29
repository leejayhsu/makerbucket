-- Existing originals keep their position-based paths.
ALTER TABLE files ADD COLUMN storage_path TEXT;
