-- Seed on activation, after the last legacy write, not during migration.
CREATE TABLE IF NOT EXISTS vocab_field_clocks (
    word_id TEXT NOT NULL,
    field_group TEXT NOT NULL CHECK (field_group IN
        ('definition', 'explanation', 'card', 'membership', 'review')),
    ts INTEGER NOT NULL,
    device TEXT NOT NULL,
    evidence TEXT NOT NULL CHECK (evidence IN ('add', 'inferred', 'explicit')),
    PRIMARY KEY (word_id, field_group)
) WITHOUT ROWID;

-- Prior synced review, preserved across a device-only profile clear.
CREATE TABLE IF NOT EXISTS vocab_review_shadow (
    word_id TEXT PRIMARY KEY NOT NULL,
    review_json TEXT NOT NULL,
    ts INTEGER NOT NULL,
    device TEXT NOT NULL,
    evidence TEXT NOT NULL CHECK (evidence IN ('add', 'inferred', 'explicit'))
);

CREATE TRIGGER IF NOT EXISTS vocab_field_clocks_delete AFTER DELETE ON vocab_words BEGIN
    DELETE FROM vocab_field_clocks WHERE word_id = OLD.id;
    DELETE FROM vocab_review_shadow WHERE word_id = OLD.id;
END;
