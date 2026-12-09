import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TAURI_DIR = path.join(REPO_ROOT, "src-tauri");

interface FileAssociation {
  ext: string[];
  name?: string;
  mimeType?: string;
  description?: string;
  role?: string;
  rank?: string;
  exportedType?: unknown;
}

interface TauriConfig {
  identifier?: string;
  bundle?: {
    fileAssociations?: FileAssociation[];
    resources?: Record<string, string>;
    macOS?: Record<string, unknown>;
    windows?: {
      digestAlgorithm?: string;
      nsis?: {
        installerHooks?: string;
      };
    };
  };
}

const EXPECTED_EXTENSIONS = [
  "epub",
  "pdf",
  "txt",
  "md",
  "markdown",
  "html",
  "htm",
  "mobi",
  "azw",
  "azw3",
  "fb2",
  "fbz",
  "cbz",
];

/** RFC 7396 JSON Merge Patch — matches `tauri_utils::config::parse::read_from`. */
function mergePatch(target: unknown, patch: unknown): unknown {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
    return structuredClone(patch);
  }
  const base: Record<string, unknown> =
    target !== null && typeof target === "object" && !Array.isArray(target)
      ? { ...(structuredClone(target) as Record<string, unknown>) }
      : {};
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (value === null) {
      delete base[key];
    } else {
      base[key] = mergePatch(base[key], value);
    }
  }
  return base;
}

function readJson<T>(relativePath: string): T {
  return JSON.parse(readFileSync(path.join(REPO_ROOT, relativePath), "utf8")) as T;
}

function readText(relativePath: string): string {
  return readFileSync(path.join(REPO_ROOT, relativePath), "utf8");
}

function stripNsisComments(source: string): string {
  return source
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*;.*$/, ""))
    .join("\n");
}

function extractMacroBody(source: string, macroName: string): string {
  const pattern = new RegExp(`!macro\\s+${macroName}\\b([\\s\\S]*?)!macroend`);
  const match = pattern.exec(source);
  assert.ok(match, `expected NSIS macro ${macroName} to be defined`);
  return match[1];
}

const baseConfig = readJson<TauriConfig>("src-tauri/tauri.conf.json");
const macosOverlay = readJson<TauriConfig>("src-tauri/tauri.macos.conf.json");
const windowsOverlay = readJson<TauriConfig>("src-tauri/tauri.windows.conf.json");

test("macOS merged config registers all book formats as Viewer + Alternate with namespaced names", () => {
  const merged = mergePatch(baseConfig, macosOverlay) as TauriConfig;
  const associations = merged.bundle?.fileAssociations ?? [];

  assert.equal(associations.length, 8, "expected 8 file association groups on macOS");

  const extensions = associations.flatMap((entry) => entry.ext);
  assert.deepEqual(extensions, EXPECTED_EXTENSIONS);

  const seenNames = new Set<string>();
  for (const entry of associations) {
    assert.equal(entry.role, "Viewer", `${entry.ext.join(",")} must use CFBundleTypeRole=Viewer`);
    assert.equal(entry.rank, "Alternate", `${entry.ext.join(",")} must use LSHandlerRank=Alternate`);
    assert.ok(entry.name, `${entry.ext.join(",")} must set an explicit namespaced name`);
    assert.match(
      entry.name,
      /^com\.klaragraff\.lantern\.[a-z0-9]+$/,
      `${entry.name} must be namespaced under com.klaragraff.lantern.*`,
    );
    assert.ok(!seenNames.has(entry.name), `duplicate association name: ${entry.name}`);
    seenNames.add(entry.name);
    assert.equal(entry.exportedType, undefined, "must not claim ownership via UTExportedTypeDeclarations");
  }

  // Release / E2E overlays touch bundle.macOS or bundle.createUpdaterArtifacts
  // and must preserve the macOS fileAssociations untouched.
  const withReleaseOverlay = mergePatch(merged, {
    bundle: {
      macOS: {
        signingIdentity: "Developer ID Application: Test",
        entitlements: "Entitlements.developer-id.plist",
      },
    },
  }) as TauriConfig;
  assert.deepEqual(withReleaseOverlay.bundle?.fileAssociations, associations);
});

test("Windows merged config disables Tauri built-in APP_ASSOCIATE and wires NSIS hooks", () => {
  const merged = mergePatch(baseConfig, windowsOverlay) as TauriConfig;

  assert.equal(
    (merged.bundle?.fileAssociations ?? []).length,
    0,
    "Windows merged config must not carry bundle.fileAssociations (triggers Tauri APP_ASSOCIATE)",
  );
  assert.equal(merged.bundle?.windows?.digestAlgorithm, "sha256");
  assert.equal(merged.bundle?.resources?.["binaries/windows/pdfium.dll"], "pdfium.dll");

  const hooksRel = merged.bundle?.windows?.nsis?.installerHooks;
  assert.ok(hooksRel, "Windows config must declare bundle.windows.nsis.installerHooks");
  const hooksPath = path.resolve(TAURI_DIR, hooksRel);
  assert.ok(existsSync(hooksPath), `installerHooks target must exist: ${hooksPath}`);
});

test("Windows NSIS hooks register Open With candidates only and clean up safely", () => {
  const merged = mergePatch(baseConfig, windowsOverlay) as TauriConfig;
  const hooksRel = merged.bundle?.windows?.nsis?.installerHooks;
  assert.ok(hooksRel);

  const raw = readFileSync(path.resolve(TAURI_DIR, hooksRel), "utf8");
  const code = stripNsisComments(raw);

  // Never invoke Tauri's hijacking macros.
  assert.doesNotMatch(code, /\bAPP_ASSOCIATE\b/);
  assert.doesNotMatch(code, /\bAPP_UNASSOCIATE\b/);

  // Every registry call must use SHCTX so per-user and per-machine installs both work.
  const regCalls = code.match(/\b(?:WriteReg\w+|DeleteReg\w+)\s+\S+/g) ?? [];
  assert.ok(regCalls.length > 0, "expected registry instructions in NSIS hooks");
  for (const call of regCalls) {
    assert.match(call, /\sSHCTX$/, `registry instruction must use SHCTX, got: ${call}`);
  }

  // Must NEVER write a default value on Software\Classes\.ext (only \OpenWithProgids).
  const writeExtKeys = [...code.matchAll(/WriteReg\w+\s+SHCTX\s+"(Software\\Classes\\\.[^"]+)"/g)].map(
    (m) => m[1],
  );
  assert.ok(writeExtKeys.length > 0, "expected OpenWithProgids writes");
  for (const key of writeExtKeys) {
    assert.match(
      key,
      /^Software\\Classes\\\.\$\{EXT\}\\OpenWithProgids$/,
      `must only write under OpenWithProgids, never directly to extension key: ${key}`,
    );
  }

  // Must NEVER delete any Software\Classes\.ext key on uninstall (only DeleteRegValue under OpenWithProgids).
  const deleteRegKeys = [...code.matchAll(/DeleteRegKey\s+(?:\/\w+\s+)?SHCTX\s+"([^"]+)"/g)].map(
    (m) => m[1],
  );
  assert.ok(deleteRegKeys.length > 0, "expected DeleteRegKey for Lantern's own keys");
  for (const key of deleteRegKeys) {
    assert.doesNotMatch(
      key,
      /^Software\\Classes\\\./i,
      `uninstall must never DeleteRegKey on an extension key: ${key}`,
    );
    assert.match(
      key,
      /^Software\\Classes\\(?:com\.klaragraff\.lantern\.|Applications\\\$\{MAINBINARYNAME\}\.exe$)/,
      `uninstall DeleteRegKey must only target Lantern-owned keys, got: ${key}`,
    );
  }

  // Register macro writes Applications\<exe>\SupportedTypes, namespaced ProgID, and OpenWithProgids.
  const registerHelper = extractMacroBody(code, "LANTERN_REGISTER_OPEN_WITH");
  assert.match(
    registerHelper,
    /WriteRegStr\s+SHCTX\s+"Software\\Classes\\Applications\\\$\{MAINBINARYNAME\}\.exe\\SupportedTypes"\s+"\.\$\{EXT\}"\s+""/,
  );
  assert.match(
    registerHelper,
    /WriteRegStr\s+SHCTX\s+"Software\\Classes\\com\.klaragraff\.lantern\.\$\{EXT\}"/,
  );
  assert.match(
    registerHelper,
    /WriteRegStr\s+SHCTX\s+"Software\\Classes\\\.\$\{EXT\}\\OpenWithProgids"\s+"com\.klaragraff\.lantern\.\$\{EXT\}"\s+""/,
  );

  // Unregister macro removes only Lantern's OpenWithProgids value and Lantern's ProgID key.
  const unregisterHelper = extractMacroBody(code, "LANTERN_UNREGISTER_OPEN_WITH");
  assert.match(
    unregisterHelper,
    /DeleteRegValue\s+SHCTX\s+"Software\\Classes\\\.\$\{EXT\}\\OpenWithProgids"\s+"com\.klaragraff\.lantern\.\$\{EXT\}"/,
  );
  assert.match(
    unregisterHelper,
    /DeleteRegKey\s+SHCTX\s+"Software\\Classes\\com\.klaragraff\.lantern\.\$\{EXT\}"/,
  );

  // Install hook registers Applications\<exe>, all 13 extensions, and notifies the shell.
  const postInstall = extractMacroBody(code, "NSIS_HOOK_POSTINSTALL");
  assert.match(
    postInstall,
    /WriteRegStr\s+SHCTX\s+"Software\\Classes\\Applications\\\$\{MAINBINARYNAME\}\.exe\\shell\\open\\command"/,
  );
  const installedExts = [
    ...postInstall.matchAll(/!insertmacro\s+LANTERN_REGISTER_OPEN_WITH\s+"([^"]+)"\s+"[^"]+"/g),
  ].map((m) => m[1]);
  assert.deepEqual(installedExts, EXPECTED_EXTENSIONS);
  assert.match(postInstall, /SHChangeNotify\(i\s+0x08000000,\s*i\s+0x1000/);

  // Uninstall hook removes all 13 extensions, Applications\<exe>, and notifies the shell.
  const preUninstall = extractMacroBody(code, "NSIS_HOOK_PREUNINSTALL");
  const uninstalledExts = [
    ...preUninstall.matchAll(/!insertmacro\s+LANTERN_UNREGISTER_OPEN_WITH\s+"([^"]+)"/g),
  ].map((m) => m[1]);
  assert.deepEqual(uninstalledExts, EXPECTED_EXTENSIONS);
  assert.match(
    preUninstall,
    /DeleteRegKey\s+SHCTX\s+"Software\\Classes\\Applications\\\$\{MAINBINARYNAME\}\.exe"/,
  );
  assert.match(preUninstall, /SHChangeNotify\(i\s+0x08000000,\s*i\s+0x1000/);
});

test("iOS and Android file import declarations remain intact", () => {
  const iosProjectYml = readText("src-tauri/gen/apple/project.yml");
  const iosPlist = readText("src-tauri/gen/apple/lantern_iOS/Info.plist");
  for (const text of [iosProjectYml, iosPlist]) {
    assert.match(text, /CFBundleDocumentTypes/);
    assert.match(text, /UTImportedTypeDeclarations/);
    assert.match(text, /org\.gribuser\.fb2/);
    assert.match(text, /org\.gribuser\.fb2\.zip/);
    assert.match(text, /com\.klaragraff\.lantern\.cbz/);
  }

  const androidManifest = readText("src-tauri/gen/android/app/src/main/AndroidManifest.xml");
  assert.match(androidManifest, /android\.intent\.action\.VIEW/);
  assert.match(androidManifest, /android\.intent\.action\.SEND/);
  assert.match(androidManifest, /android\.intent\.action\.SEND_MULTIPLE/);
  assert.match(androidManifest, /application\/epub\+zip/);
  assert.match(androidManifest, /application\/pdf/);
});
