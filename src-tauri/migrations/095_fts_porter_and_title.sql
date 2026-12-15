-- Migration 095 — switch `book_chunks_fts` to the Porter stemmer and add a
-- third indexed column (`seg_title`) for cleaned informative section titles.
--
-- Why the table is dropped and recreated: FTS5 virtual tables fix both their
-- column list and tokenizer at creation time (ALTER TABLE cannot change
-- either). `book_chunks` rows — including paid `context_line` values — are
-- never deleted; only the dangling `fts_rowid` pointer is cleared so per-book
-- on-demand rebuilds and the startup background rebuild can populate rows
-- incrementally without rowid collisions or duplicate inserts, and re-running
-- this migration stays idempotent.

DROP TABLE IF EXISTS book_chunks_fts;

CREATE VIRTUAL TABLE book_chunks_fts USING fts5(
  seg_text,
  seg_context,
  seg_title,
  chunk_id UNINDEXED,
  book_id UNINDEXED,
  tokenize = 'porter unicode61 remove_diacritics 2'
);

UPDATE book_chunks SET fts_rowid = NULL;

CREATE TABLE IF NOT EXISTS fts_rebuild_state (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  fts_version INTEGER NOT NULL
);

DELETE FROM fts_rebuild_state;
