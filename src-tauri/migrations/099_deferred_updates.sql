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
    event_json TEXT NOT NULL,
    PRIMARY KEY (device, event_id)
);
CREATE INDEX IF NOT EXISTS deferred_updates_order ON _deferred_updates(ts, device, event_id);
