-- One local row per library. Its presence means activation committed.
CREATE TABLE IF NOT EXISTS _sync_repair (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    capture_pending INTEGER NOT NULL DEFAULT 1 CHECK (capture_pending IN (0, 1)),
    capture_cursor TEXT,
    publish_pending INTEGER NOT NULL CHECK (publish_pending IN (0, 1))
);

-- Local alternatives only. Never copy them to a peer or transfer estimate.
CREATE TABLE IF NOT EXISTS _sync_repair_conflicts (
    entity TEXT NOT NULL CHECK (entity IN ('book', 'note', 'vocab')),
    entity_id TEXT NOT NULL,
    book_id TEXT,
    alternative TEXT NOT NULL,
    PRIMARY KEY (entity, entity_id, alternative)
);
CREATE INDEX IF NOT EXISTS sync_repair_conflicts_book ON _sync_repair_conflicts(book_id);

CREATE TRIGGER IF NOT EXISTS sync_repair_delete_word AFTER DELETE ON vocab_words BEGIN
    DELETE FROM _sync_repair_conflicts WHERE entity = 'vocab' AND entity_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS sync_repair_delete_note AFTER DELETE ON notes BEGIN
    DELETE FROM _sync_repair_conflicts WHERE entity = 'note' AND entity_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS sync_repair_delete_book AFTER DELETE ON books BEGIN
    DELETE FROM _sync_repair_conflicts WHERE book_id = OLD.id
      AND (entity <> 'note' OR NOT EXISTS (
          SELECT 1 FROM _tombstones WHERE entity = 'book' AND id = OLD.id AND note_policy = 'keep'
      ));
    DELETE FROM _sync_repair_conflicts WHERE entity = 'book' AND entity_id = OLD.id;
END;

-- A permanent delete can arrive without a live row. BEFORE INSERT also
-- covers the UPDATE arm of insert_tombstone's upsert on repeat delivery.
-- The merge layer has already mapped legacy bookmark IDs to notes.
CREATE TRIGGER IF NOT EXISTS sync_repair_tombstone BEFORE INSERT ON _tombstones
WHEN NEW.entity IN ('note', 'book', 'vocab') BEGIN
    DELETE FROM _sync_repair_conflicts WHERE entity = NEW.entity AND entity_id = NEW.id;
    DELETE FROM blank_positions WHERE NEW.entity = 'note' AND note_id = NEW.id;
    DELETE FROM vocab_field_clocks WHERE NEW.entity = 'vocab' AND word_id = NEW.id;
    DELETE FROM vocab_review_shadow WHERE NEW.entity = 'vocab' AND word_id = NEW.id;
    DELETE FROM _sync_repair_conflicts
    WHERE NEW.entity = 'book' AND book_id = NEW.id
      AND (entity <> 'note' OR COALESCE(NEW.note_policy,
          (SELECT note_policy FROM _tombstones WHERE entity = 'book' AND id = NEW.id),
          'drop') <> 'keep');
END;
