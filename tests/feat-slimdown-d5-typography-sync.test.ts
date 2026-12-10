import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import {
  cloudSyncNotices,
  unreadablePeers,
  type CloudNotice,
  type RemoteSyncView,
} from "../src/components/settings/cloud-sync-status.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readRepo = (relPath: string) => readFileSync(path.join(REPO_ROOT, relPath), "utf8");

/**
 * Extracts and executes a top-level exported helper function directly from a
 * `.tsx` component file so unit tests exercise the real implementation without
 * needing a DOM or bundling React.
 */
function loadExportedHelper<T>(
  relPath: string,
  fnName: string,
  extraDeclarations: string[] = [],
): T {
  const source = readRepo(relPath);
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const snippets: string[] = [];

  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      const decl = stmt.declarationList.declarations[0];
      if (decl && ts.isIdentifier(decl.name) && extraDeclarations.includes(decl.name.text)) {
        snippets.push(stmt.getText(sf));
      }
    }
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === fnName) {
      snippets.push(stmt.getText(sf).replace(/^export\s+/, ""));
    }
  }

  assert.ok(snippets.length > 0, `Could not find ${fnName} in ${relPath}`);
  const js = ts.transpile(
    `${snippets.join("\n")}\n${fnName};`,
    { target: ts.ScriptTarget.ES2022 },
  );
  return runInNewContext(js, { Set, Boolean }) as T;
}

describe("[D5-1] ReaderSettings typography popover slimdown", () => {
  const readerSettingsSource = readRepo("src/components/ReaderSettings.tsx");

  it("removes the four-step scopeView conflict merger state machine and noisy banners", () => {
    assert.doesNotMatch(readerSettingsSource, /\bscopeView\b/);
    assert.doesNotMatch(readerSettingsSource, /\blist_reader_setting_conflicts\b/);
    assert.doesNotMatch(readerSettingsSource, /\bselectedConflictIds\b/);
    assert.doesNotMatch(readerSettingsSource, /\bconflictQuery\b/);
    assert.doesNotMatch(readerSettingsSource, /\bfilterReaderSettingConflicts\b/);
    assert.doesNotMatch(readerSettingsSource, /\btoggleVisibleConflictSelection\b/);
    assert.doesNotMatch(readerSettingsSource, /\boverrideNote\b/);
    assert.doesNotMatch(readerSettingsSource, /readerSettings\.scope\.followingAll/);
    assert.doesNotMatch(readerSettingsSource, /readerSettings\.scope\.chooseHeading/);
    assert.doesNotMatch(readerSettingsSource, /readerSettings\.scope\.confirmHeading/);
  });

  it("keeps a collapsed compatibility disclosure for existing per-book overrides with direct promote and restore plus undo", () => {
    assert.match(readerSettingsSource, /<details[^>]*data-reader-scope-disclosure/);
    assert.match(readerSettingsSource, /<DisclosureSummary[\s\S]*?readerSettings\.scope\.overrideCount/);
    assert.match(readerSettingsSource, /onPromoteBookOverrides\(\[\],\s*\(undo\)\s*=>/);
    assert.match(readerSettingsSource, /readerSettings\.scope\.restoreAll/);
    assert.match(readerSettingsSource, /pendingUndo && isPendingUndoActionable\(pendingUndo\)/);
    assert.match(readerSettingsSource, /t\("common\.undo"\)/);
  });

  it("preserves backwards-compatible exports and Reader.tsx prop contract", () => {
    assert.match(readerSettingsSource, /export interface ReaderSettingsState\b/);
    assert.match(readerSettingsSource, /export function PageTurnBindingButton\b/);
    assert.match(readerSettingsSource, /export default memo\(ReaderSettings\)/);
    assert.match(readerSettingsSource, /globalSettings:\s*ReaderSettingsState/);
    assert.match(readerSettingsSource, /onPromoteBookOverrides\?:/);
    assert.match(readerSettingsSource, /onRestoreBookOverrides\?:/);
  });
});

describe("[D5-2] LibrarySyncSettings collapsed diagnostics & alert auto-expand", () => {
  const source = readRepo("src/components/settings/LibrarySyncSettings.tsx");
  const hasLibrarySyncDiagnosticAlert = loadExportedHelper<
    (input: {
      error: string | null;
      syncOn: boolean;
      uploadPaused: boolean;
      peers: ReadonlyArray<{
        newer_than_this?: boolean;
        older_than_this?: boolean;
        snapshot_problem?: "waiting" | "unreadable" | "too_large" | null;
      }>;
    }) => boolean
  >("src/components/settings/LibrarySyncSettings.tsx", "hasLibrarySyncDiagnosticAlert");

  it("stays collapsed (false) in healthy everyday sync states", () => {
    assert.equal(
      hasLibrarySyncDiagnosticAlert({
        error: null,
        syncOn: true,
        uploadPaused: false,
        peers: [
          { newer_than_this: false, older_than_this: false, snapshot_problem: null },
          { snapshot_problem: "waiting" },
        ],
      }),
      false,
    );
    assert.equal(
      hasLibrarySyncDiagnosticAlert({
        error: null,
        syncOn: false,
        uploadPaused: true,
        peers: [{ snapshot_problem: "unreadable" }],
      }),
      false,
    );
  });

  it("auto-expands (true) when an actionable error, upload pause, version mismatch, or unreadable/oversized snapshot occurs", () => {
    assert.equal(
      hasLibrarySyncDiagnosticAlert({
        error: "SYNC_FOLDER_NOT_WRITABLE",
        syncOn: false,
        uploadPaused: false,
        peers: [],
      }),
      true,
    );
    assert.equal(
      hasLibrarySyncDiagnosticAlert({
        error: null,
        syncOn: true,
        uploadPaused: true,
        peers: [],
      }),
      true,
    );
    assert.equal(
      hasLibrarySyncDiagnosticAlert({
        error: null,
        syncOn: true,
        uploadPaused: false,
        peers: [{ snapshot_problem: "unreadable" }],
      }),
      true,
    );
    assert.equal(
      hasLibrarySyncDiagnosticAlert({
        error: null,
        syncOn: true,
        uploadPaused: false,
        peers: [{ snapshot_problem: "too_large" }],
      }),
      true,
    );
    assert.equal(
      hasLibrarySyncDiagnosticAlert({
        error: null,
        syncOn: true,
        uploadPaused: false,
        peers: [{ newer_than_this: true }],
      }),
      true,
    );
    assert.equal(
      hasLibrarySyncDiagnosticAlert({
        error: null,
        syncOn: true,
        uploadPaused: false,
        peers: [{ older_than_this: true }],
      }),
      true,
    );
  });

  it("keeps main view clean and folds DBA maintenance controls into the diagnostics Disclosure", () => {
    const jsxStart = source.indexOf("return (\n    <>");
    const detailsStart = source.indexOf('data-sync-diagnostics="icloud"');
    assert.ok(jsxStart > 0 && detailsStart > jsxStart, "LibrarySyncSettings must render a collapsed diagnostics <details> section");
    const mainView = source.slice(jsxStart, detailsStart);
    const diagnosticsView = source.slice(detailsStart);

    // Main view keeps toggle, lastSyncAt, and peer summary without DBA controls.
    assert.match(mainView, /settings\.librarySync\.toggleIcloud/);
    assert.match(mainView, /settings\.librarySync\.lastSyncAt/);
    assert.match(mainView, /settings\.librarySync\.otherDevices/);
    assert.doesNotMatch(mainView, /settings\.librarySync\.compact/);
    assert.doesNotMatch(mainView, /movedPeers\.map/);
    assert.doesNotMatch(mainView, /peerSnapshotUnreadable/);
    assert.doesNotMatch(mainView, /setPendingRemoval/);

    // Diagnostics disclosure holds DBA maintenance and reuses existing i18n key.
    assert.match(diagnosticsView, /<DisclosureSummary[\s\S]*?settings\.diagnostics\.title/);
    assert.match(diagnosticsView, /settings\.librarySync\.compact/);
    assert.match(diagnosticsView, /movedPeers\.map/);
    assert.match(diagnosticsView, /peerSnapshotUnreadable/);
    assert.match(diagnosticsView, /setPendingRemoval/);
    assert.match(diagnosticsView, /settings\.librarySync\.dataSize/);
  });
});

describe("[D5-2] CloudDriveSyncSettings collapsed diagnostics & notice partitioning", () => {
  const source = readRepo("src/components/settings/CloudDriveSyncSettings.tsx");
  const partitionCloudSyncNotices = loadExportedHelper<
    (
      notices: readonly CloudNotice[],
      options: {
        error: string | null;
        alongsideIcloud: boolean;
        peers: ReadonlyArray<{ device_uuid: string; newer_than_this?: boolean }>;
        unreadablePeerIds: ReadonlySet<string>;
      },
    ) => { primary: CloudNotice[]; diagnostic: CloudNotice[]; hasAlert: boolean }
  >(
    "src/components/settings/CloudDriveSyncSettings.tsx",
    "partitionCloudSyncNotices",
    ["PRIMARY_CLOUD_STATUS_KEYS"],
  );

  const baseStatus = {
    passes: 3,
    last_success_ms: 1_000_000,
    last_error: null,
    failures_in_a_row: 0,
    own_conflict: null,
    refused: [] as [string, number][],
    failed: [] as [string, string][],
    held_deletions: [] as string[],
    remote_only_books: 0,
    last_bytes_up: 0,
    last_bytes_down: 0,
    relay: null,
  };

  const healthyView: RemoteSyncView = {
    signed_in: true,
    alongside_icloud: false,
    provider: "nutstore",
    server_url: null,
    username: "reader@example.com",
    running: true,
    status: baseStatus,
  };

  it("keeps healthy status in primary view and keeps diagnostics collapsed", () => {
    const notices = cloudSyncNotices(healthyView, [], 1_000_000 + 60_000);
    const result = partitionCloudSyncNotices(notices, {
      error: null,
      alongsideIcloud: false,
      peers: [{ device_uuid: "11111111-1111-1111-1111-111111111111" }],
      unreadablePeerIds: new Set(),
    });
    assert.deepEqual(Array.from(result.primary, (n) => n.key), ["settings.cloudSync.status.ok"]);
    assert.deepEqual(Array.from(result.diagnostic), []);
    assert.equal(result.hasAlert, false);
  });

  it("folds passive relay status into diagnostics without triggering an alert auto-expand", () => {
    const relayView: RemoteSyncView = {
      ...healthyView,
      alongside_icloud: true,
      status: { ...baseStatus, relay: { active: true, by_name: null } },
    };
    const notices = cloudSyncNotices(relayView, [], 1_000_000 + 60_000);
    const result = partitionCloudSyncNotices(notices, {
      error: null,
      alongsideIcloud: true,
      peers: [],
      unreadablePeerIds: new Set(),
    });
    assert.deepEqual(Array.from(result.primary, (n) => n.key), ["settings.cloudSync.status.ok"]);
    assert.deepEqual(Array.from(result.diagnostic, (n) => n.key), ["settings.cloudSync.status.relaying"]);
    assert.equal(result.hasAlert, false);
  });

  it("auto-expands diagnostics for unreadable snapshots, own conflicts, held deletions, or errors", () => {
    const peerId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const problemView: RemoteSyncView = {
      ...healthyView,
      status: {
        ...baseStatus,
        own_conflict: "logs/me.snapshot.json",
        held_deletions: ["books/1.epub"],
        refused: [[`logs/${peerId}.snapshot.json`, 99999999]],
      },
    };
    const peers = [{ device_uuid: peerId, name: "Old iPad" }];
    const notices = cloudSyncNotices(problemView, peers, 1_000_000 + 60_000);
    const result = partitionCloudSyncNotices(notices, {
      error: null,
      alongsideIcloud: false,
      peers,
      unreadablePeerIds: unreadablePeers(problemView.status),
    });
    assert.equal(result.primary.length, 0);
    assert.ok(result.diagnostic.some((n) => n.key === "settings.cloudSync.status.ownConflict"));
    assert.ok(result.diagnostic.some((n) => n.key === "settings.cloudSync.status.heldDeletions"));
    assert.ok(result.diagnostic.some((n) => n.key === "settings.cloudSync.status.peerUnreadable"));
    assert.equal(result.hasAlert, true);
  });

  it("keeps signed-in peer summary clean and moves peer removal & engineering notices into the diagnostics Disclosure", () => {
    const signedInStart = source.indexOf("const { primary: primaryNotices");
    const detailsStart = source.indexOf('data-sync-diagnostics="cloud"');
    assert.ok(signedInStart > 0 && detailsStart > signedInStart);

    const signedInMain = source.slice(signedInStart, detailsStart);
    const diagnosticsView = source.slice(detailsStart);

    assert.match(signedInMain, /primaryNotices\.map/);
    assert.match(signedInMain, /settings\.cloudSync\.otherDevices/);
    assert.doesNotMatch(signedInMain, /settings\.cloudSync\.removeDevice/);
    assert.doesNotMatch(signedInMain, /diagnosticNotices\.map/);

    assert.match(diagnosticsView, /<DisclosureSummary[\s\S]*?settings\.diagnostics\.title/);
    assert.match(diagnosticsView, /diagnosticNotices\.map/);
    assert.match(diagnosticsView, /settings\.cloudSync\.removeDevice/);
    assert.match(diagnosticsView, /removeDeviceUnreadableHint/);
  });
});
