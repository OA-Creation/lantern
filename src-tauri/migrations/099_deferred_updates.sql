-- Revisit logs that older readers may have acknowledged without the target
-- row. Only schedule this on first creation, including on a migration rerun.
UPDATE _replay_state SET reread_pending = 1
WHERE last_event_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = '_deferred_updates');

-- Local delivery state only. Keep distinct writes, including two different
-- fields stamped in the same transaction by the same peer.
CREATE TABLE IF NOT EXISTS _deferred_updates (
    device TEXT NOT NULL,
    event_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    entity TEXT NOT NULL,
    target TEXT NOT NULL,
    chat TEXT,
    field TEXT,
    queued_at INTEGER NOT NULL,
    ready INTEGER NOT NULL DEFAULT 0,
    event_json TEXT NOT NULL,
    PRIMARY KEY (device, event_id),
    UNIQUE (device, entity, target, field)
);
CREATE INDEX IF NOT EXISTS deferred_updates_order ON _deferred_updates(ts, device, event_id) WHERE ready = 1;
CREATE INDEX IF NOT EXISTS deferred_updates_expiry ON _deferred_updates(queued_at);
CREATE INDEX IF NOT EXISTS deferred_updates_target ON _deferred_updates(entity, target);
CREATE INDEX IF NOT EXISTS deferred_updates_chat ON _deferred_updates(chat) WHERE chat IS NOT NULL;

-- Wake only matching edits, including for local writes and snapshot chunks.
-- The flag commits with the parent and survives a restart before replay.
CREATE TRIGGER IF NOT EXISTS deferred_books AFTER INSERT ON books BEGIN
    UPDATE _deferred_updates SET ready = 1 WHERE entity = 'book' AND target = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS deferred_highlights AFTER INSERT ON highlights BEGIN
    UPDATE _deferred_updates SET ready = 1 WHERE entity = 'highlight' AND target = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS deferred_vocab_words AFTER INSERT ON vocab_words BEGIN
    UPDATE _deferred_updates SET ready = 1 WHERE entity = 'vocab' AND target = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS deferred_collections AFTER INSERT ON collections BEGIN
    UPDATE _deferred_updates SET ready = 1 WHERE entity = 'collection' AND target = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS deferred_chats AFTER INSERT ON chats BEGIN
    UPDATE _deferred_updates SET ready = 1 WHERE entity = 'chat' AND target = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS deferred_chat_messages AFTER INSERT ON chat_messages BEGIN
    UPDATE _deferred_updates SET ready = 1 WHERE entity = 'chat_message' AND target = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS deferred_tombstone AFTER INSERT ON _tombstones BEGIN
    DELETE FROM _deferred_updates WHERE entity = NEW.entity AND target = NEW.id;
    DELETE FROM _deferred_updates WHERE NEW.entity = 'chat' AND chat = NEW.id;
END;
