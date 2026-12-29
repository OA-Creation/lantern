/**
 * Adding books from a WebDAV drive (docs/impls/webdav-transport.md, "Reading
 * books from a drive"): what the settings block and the folder browser share.
 */

/** Off until every part is in place; `libraryDriveOffered` is the only reader. */
const LIBRARY_DRIVE_READY = false;
/** Set to "1" to look at the unfinished screens in a test build or the harness. */
export const LIBRARY_DRIVE_PREVIEW_KEY = "lantern:library-drive-preview";

export function libraryDriveOffered(): boolean {
  if (LIBRARY_DRIVE_READY) return true;
  try {
    return localStorage.getItem(LIBRARY_DRIVE_PREVIEW_KEY) === "1";
  } catch {
    return false;
  }
}

/** What `library_drive_status` returns; the password never leaves the backend. */
export interface LibraryDriveAccount {
  server_url: string;
  username: string;
  plain_http_accepted: boolean;
}

/** `http://` sends the password and the books unencrypted, so the reader is told first. */
export function isPlainHttp(address: string): boolean {
  return /^http:\/\//i.test(address);
}

const ERROR_KEYS: Record<string, string> = {
  AUTH: "libraryDrive.error.auth",
  FORBIDDEN: "libraryDrive.error.forbidden",
  NOT_FOUND: "libraryDrive.error.notFound",
  OFFLINE: "libraryDrive.error.offline",
  INTERRUPTED: "libraryDrive.error.interrupted",
  THROTTLED: "libraryDrive.error.throttled",
  SERVER_ERROR: "libraryDrive.error.server",
  PROTOCOL: "libraryDrive.error.notWebdav",
  CONFIG: "libraryDrive.error.config",
  PLAIN_HTTP: "libraryDrive.plainHttp",
};

/**
 * The sentence for an error a `library_drive_*` command returned, or null when
 * a later connect or disconnect overtook this one and there is nothing to say.
 */
export function libraryDriveErrorKey(error: string): string | null {
  const code = /LIBRARY_DRIVE_([A-Z_]+)/.exec(error)?.[1] ?? "";
  if (code === "SUPERSEDED") return null;
  return ERROR_KEYS[code] ?? "libraryDrive.error.generic";
}
