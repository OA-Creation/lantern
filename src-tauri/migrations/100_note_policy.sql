-- Absence is unknown. A retained origin names a deleted book, never a live FK.
ALTER TABLE _tombstones ADD COLUMN note_policy TEXT
    CHECK (note_policy IS NULL OR (entity = 'book' AND note_policy IN ('keep', 'drop')));
ALTER TABLE notes ADD COLUMN retained_from TEXT;
ALTER TABLE notes ADD COLUMN legacy_proof INTEGER NOT NULL DEFAULT 0
    CHECK (legacy_proof IN (0, 1) AND (legacy_proof = 0 OR retained_from IS NOT NULL));
CREATE INDEX notes_retained_origin ON notes(retained_from) WHERE retained_from IS NOT NULL;

CREATE TABLE blank_positions (
    note_id TEXT PRIMARY KEY NOT NULL,
    retained_from TEXT NOT NULL,
    legacy_proof INTEGER NOT NULL DEFAULT 0 CHECK (legacy_proof IN (0, 1)),
    updated_at INTEGER NOT NULL,
    updated_by_device TEXT NOT NULL
);
CREATE INDEX blank_positions_origin ON blank_positions(retained_from);
