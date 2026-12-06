-- Bootstrap-only migration for a new database using the preceding schema; do not replay.
-- Current fresh installs use schema.sql. Existing houses are upgraded by the worker,
-- including concurrent first requests; no manual migration is required.
-- Resting events remain in hot storage with their full content.
ALTER TABLE events_hot ADD COLUMN resting_since TEXT;
ALTER TABLE events_hot ADD COLUMN superseded_by INTEGER;
ALTER TABLE events_hot ADD COLUMN similar_to INTEGER;
ALTER TABLE events_hot ADD COLUMN similarity_checked_at TEXT;
CREATE TABLE IF NOT EXISTS restored_archive_objects (
  event_id INTEGER NOT NULL,
  r2_path TEXT NOT NULL,
  PRIMARY KEY (event_id, r2_path)
);
