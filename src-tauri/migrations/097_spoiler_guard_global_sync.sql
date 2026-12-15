-- Spoiler guard is now a single global synced setting (`ai_spoiler_guard`).
-- Remove legacy per-book overrides so old `book_spoiler_guard_*` rows can never
-- shadow the global toggle, and clear the untouched migration-026 default seed
-- row (`'true'` with zero clock) so fresh installs render default-on without
-- publishing a stale unedited row into sync snapshots.
DELETE FROM settings WHERE key LIKE 'book_spoiler_guard_%';
DELETE FROM settings
WHERE key = 'ai_spoiler_guard'
  AND value = 'true'
  AND updated_at = 0
  AND updated_by_device = '';
