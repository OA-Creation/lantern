-- Classification needs evidence outside SQLite. Leave the source clock untouched.
ALTER TABLE books ADD COLUMN source_quality TEXT NOT NULL DEFAULT 'legacy'
    CHECK (source_quality IN ('legacy', 'complete', 'provisional', 'conflicting'));
