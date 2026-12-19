-- Older readers recorded snapshot ids even when they applied only the log
-- tail. Recheck each snapshot once when available, keeping the log position.
UPDATE _replay_state SET last_snapshot_id = NULL WHERE last_snapshot_id IS NOT NULL;
