-- Migration 096 — C4 parent-child + cross-chunk bridge subchunk embeddings
-- and C5b section-title-aware embedding input hashes.
--
-- All rows in `book_subchunk_embeddings` and the `embed_input_sha256` column
-- are device-local derived data: never synced, never written to snapshots,
-- and cascade-deleted with their book via `sync::merge::BOOK_OWNED_TABLES`.
-- Existing parent vectors, `book_chunks.context_line`, and `ai_result_cache`
-- are preserved untouched.

CREATE TABLE IF NOT EXISTS book_subchunk_embeddings (
  id                 TEXT PRIMARY KEY,
  book_id            TEXT NOT NULL,
  parent_chunk_id    TEXT NOT NULL,
  bridge_chunk_id    TEXT,
  sub_index          INTEGER NOT NULL,
  embedding          BLOB NOT NULL,
  dimensions         INTEGER NOT NULL,
  model              TEXT NOT NULL,
  source_sha256      TEXT NOT NULL,
  input_sha256       TEXT NOT NULL,
  created_at         INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_book_subchunk_embeddings_book
  ON book_subchunk_embeddings(book_id, dimensions);

CREATE INDEX IF NOT EXISTS idx_book_subchunk_embeddings_parent
  ON book_subchunk_embeddings(parent_chunk_id);

-- Unified SHA-256 of the exact parent embedding input (section_title +
-- context_line + text). Existing rows default to ''; application code treats
-- rows with '' and no informative section title (where context_sha256 matches)
-- as current so upgrading books do not redundantly re-embed unchanged chunks.
-- Kept as the final statement so re-running migration 096 through
-- `Db::apply_migration` stays idempotent if the column already exists.
ALTER TABLE book_chunk_embeddings
  ADD COLUMN embed_input_sha256 TEXT NOT NULL DEFAULT '';
