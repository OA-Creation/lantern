import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** The backend's `sync::activity::Snapshot` (event `sync-activity`). */
export type SyncPhase = "collect" | "drive" | "merge";
export type SyncState = "idle" | "syncing" | "ok" | "failed";

export interface SyncChannelLine {
  last_ok_ms: number | null;
  error_code: string | null;
  bytes_up: number;
  bytes_down: number;
}

export interface SyncActivitySnapshot {
  state: SyncState;
  phase: SyncPhase | null;
  phases: SyncPhase[];
  sent: number;
  received: number;
  files_up: number;
  files_down: number;
  bytes_up: number;
  bytes_down: number;
  error_code: string | null;
  error_channel: "folder" | "drive" | null;
  last_ok_ms: number | null;
  started_ms: number | null;
  folder: SyncChannelLine;
  drive: SyncChannelLine;
}

export interface SyncActivity {
  snapshot: SyncActivitySnapshot | null;
  /** Which channels are on. Neither: sync is off and nothing is shown. */
  icloud: boolean;
  drive: boolean;
  /** Merge progress of the tick under way (`sync-progress`). */
  merge: { applied: number; total: number } | null;
  syncNow: () => Promise<void>;
  stop: () => Promise<void>;
}

/**
 * Past the startup command budget window (`STARTUP_WINDOW_MS = 3000` in
 * `harness/smoke-gate.mjs`), anchored on the first mount with enough headroom
 * so slow cold starts (e.g. >1s before `[data-book-cover]` paints on CI) do
 * not race `sync_activity` into the post-shelf startup window. Later mounts
 * (such as opening Settings after startup) still refresh immediately, and
 * backend `sync-activity` / `sync-initial-tick-done` events update live at
 * any time.
 */
export const STARTUP_QUIET_MS = 6_000;
let quietUntil: number | null = null;

/**
 * The app-wide sync status: one source for the rail button, the phone's
 * shelf button and the settings block. Reads the backend's snapshot on
 * mount (deferred past the startup window so cold launch stays within the
 * startup command budget; later mounts such as Settings read immediately)
 * and follows `sync-activity` after.
 */
export function useSyncActivity(): SyncActivity {
  const [snapshot, setSnapshot] = useState<SyncActivitySnapshot | null>(null);
  const [channels, setChannels] = useState({ icloud: false, drive: false });
  const [merge, setMerge] = useState<{ applied: number; total: number } | null>(null);

  const refresh = useCallback(async () => {
    try {
      const view = await invoke<SyncActivitySnapshot & { icloud_on: boolean; drive_on: boolean }>("sync_activity");
      const { icloud_on, drive_on, ...rest } = view;
      setSnapshot(rest);
      setChannels({ icloud: icloud_on, drive: drive_on });
    } catch {
      // Not in the app shell (tests, the web build): nothing to show.
    }
  }, []);

  useEffect(() => {
    const now = Date.now();
    if (quietUntil === null) quietUntil = now + STARTUP_QUIET_MS;
    const wait = quietUntil - now;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (wait > 0) {
      timer = setTimeout(() => void refresh(), wait);
    } else {
      void refresh();
    }
    const unlisteners = [
      listen<SyncActivitySnapshot>("sync-activity", (event) => {
        setSnapshot(event.payload);
        if (event.payload.state !== "syncing") setMerge(null);
      }),
      listen<{ applied: number; total: number }>("sync-progress", (event) => setMerge(event.payload)),
      // Switches turned on or off, sign-in to the drive.
      listen("remote-sync-status", () => void refresh()),
      listen("sync-initial-tick-done", () => void refresh()),
    ];
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      for (const unlisten of unlisteners) void unlisten.then((fn) => fn()).catch(() => {});
    };
  }, [refresh]);

  const syncNow = useCallback(async () => {
    setMerge(null);
    try {
      const next = await invoke<SyncActivitySnapshot>("sync_now_all");
      setSnapshot(next);
    } catch {
      void refresh();
    }
  }, [refresh]);

  const stop = useCallback(async () => {
    await invoke("sync_cancel").catch(() => {});
    void refresh();
  }, [refresh]);

  return { snapshot, icloud: channels.icloud, drive: channels.drive, merge, syncNow, stop };
}

/** "刚刚" / "3 分钟前" … with the cloud-drive keys already translated. */
export function relativeTime(ms: number, now: number, t: (key: string, values?: Record<string, unknown>) => string): string {
  const minutes = Math.max(0, Math.floor((now - ms) / 60_000));
  if (minutes < 1) return t("settings.cloudSync.justNow");
  if (minutes < 60) return t("settings.cloudSync.minutesAgo", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("settings.cloudSync.hoursAgo", { count: hours });
  return t("settings.cloudSync.daysAgo", { count: Math.floor(hours / 24) });
}

/** Bytes for a status line: "38 KB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The i18n key for a failure code: known codes get their own sentence. */
export function failureKey(code: string | null): string {
  switch (code) {
    case "offline":
    case "auth":
    case "throttled":
    case "storage_full":
    case "server_error":
      return `syncActivity.error.${code}`;
    default:
      return "syncActivity.error.other";
  }
}
