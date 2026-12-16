/**
 * Serializes async backend writes that target the same logical key/row so
 * rapid fire-and-forget or overlapping clicks never land out of order once
 * Tauri commands run concurrently off the main thread.
 *
 * Distinct keys still run in parallel, a rejected write never stalls later
 * writes on the same key, and idle keys are removed from the map automatically.
 */
const queues = new Map<string, Promise<unknown>>();

export function enqueueByKey<T>(key: string, write: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(write);
  const cleanup = () => {
    if (queues.get(key) === next) queues.delete(key);
  };
  next.then(cleanup, cleanup);
  queues.set(key, next);
  return next;
}

export const GLOBAL_SETTINGS_QUEUE_KEY = "settings:global";
export const bookSettingsQueueKey = (bookId: string) => `book-settings:${bookId}`;
export const highlightsQueueKey = (bookId: string) => `highlights:${bookId}`;
export const wordMarksQueueKey = (bookId: string) => `word-marks:${bookId}`;
export const vocabQueueKey = (id: string) => `vocab:${id}`;
export const noteQueueKey = (
  id: string | null | undefined,
  bookId?: string | null,
  location?: string | null,
) => (id ? `note:${id}` : `note:new:${bookId ?? ""}:${location ?? ""}`);
