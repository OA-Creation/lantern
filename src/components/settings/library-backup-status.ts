export interface LibraryBackupStatus {
  /** Rises with every snapshot the backend takes. */
  revision: number;
  dir: string | null;
  online: boolean;
  auto: boolean;
  running: boolean;
  copied: number;
  total: number;
  last_at: number | null;
  books_backed_up: number;
  books_unavailable: number;
  error: string | null;
}

/** A short backup can finish before the command that started it has replied,
 * so the older "running" reply must not replace the final event. */
export function newerBackupStatus(
  shown: LibraryBackupStatus | null,
  next: LibraryBackupStatus,
): LibraryBackupStatus {
  return shown && shown.revision > next.revision ? shown : next;
}
