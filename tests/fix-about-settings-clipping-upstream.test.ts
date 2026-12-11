import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const aboutSource = readFileSync("src/components/settings/AboutSettings.tsx", "utf8");
const settingsRowSource = readFileSync("src/components/settings/SettingsRow.tsx", "utf8");
const readmeSource = readFileSync("README.md", "utf8");
const zhLocale = JSON.parse(readFileSync("src/i18n/zh.json", "utf8")) as Record<string, string>;
const enLocale = JSON.parse(readFileSync("src/i18n/en.json", "utf8")) as Record<string, string>;

test("AboutSettings uses normal block flow and SettingsRow so Check for Updates hint is never clipped", () => {
  // Wrapping sibling `.settings-row` blocks in `flex flex-col` turns them into
  // flex items that paint atomically in DOM order, causing the following row's
  // `box-shadow: 0 -12px 0 0 var(--settings-group-fill)` to paint over the
  // bottom of the preceding row's subtitle.
  assert.doesNotMatch(
    aboutSource,
    /return\s*\(\s*(?:\/\/[^\n]*\n\s*)*<div className="[^"]*\bflex-col\b/,
    "AboutSettings outer container must stay normal block flow, not flex-col",
  );
  assert.match(aboutSource, /import SettingsRow from "\.\/SettingsRow";/);
  assert.match(
    aboutSource,
    /<SettingsRow[\s\S]*?title=\{t\("settings\.about\.checkForUpdates"\)\}[\s\S]*?hint=\{updateHint\}/,
    "Check for Updates row must render through SettingsRow so its hint gets descender-safe layout",
  );

  // Every link button row in normal block flow must keep w-full so it spans the pane width.
  const buttonClassMatches = [...aboutSource.matchAll(/<button[\s\S]*?className="([^"]*\bsettings-row\b[^"]*)"/g)];
  assert.ok(buttonClassMatches.length >= 5, `expected at least 5 settings-row link buttons, found ${buttonClassMatches.length}`);
  for (const match of buttonClassMatches) {
    assert.match(match[1], /\bw-full\b/, `settings-row button must include w-full in block flow: "${match[1]}"`);
  }
});

test("SettingsRow gives every .settings-hint descender-safe line-height and bottom clearance", () => {
  const hintParagraphs = [...settingsRowSource.matchAll(/<p className="([^"]*\bsettings-hint\b[^"]*)">\{hint\}<\/p>/g)];
  assert.equal(hintParagraphs.length, 2, "SettingsRow should render both stacked and standard .settings-hint paragraphs");
  for (const [, classes] of hintParagraphs) {
    assert.match(
      classes,
      /\bleading-\[1\.45\]!/,
      `.settings-hint must override unlayered line-height: 1.4 with leading-[1.45]!: "${classes}"`,
    );
    assert.match(
      classes,
      /\bpb-0\.5\b/,
      `.settings-hint must include pb-0.5 bottom clearance for CJK punctuation and Latin descenders: "${classes}"`,
    );
  }

  // Confirm the checkForUpdatesHint stays comfortably inside desktop single-line hint budgets.
  assert.ok(zhLocale["settings.about.checkForUpdatesHint"].length <= 36);
  assert.ok(enLocale["settings.about.checkForUpdatesHint"].length <= 75);
});

test("AboutSettings removes all upstream baseline and upstream project/Quill UI display while keeping GitHub Issues and README attribution", () => {
  const forbiddenPatterns: Array<[string, RegExp]> = [
    ["upstream_baseline field", /\bupstream_baseline\b/i],
    ["upstreamBaseline i18n key", /settings\.about\.upstreamBaseline/],
    ["Upstream baseline diagnostics text", /Upstream baseline/i],
    ["upstream_repository field", /\bupstream_repository\b/i],
    ["UPSTREAM_REPOSITORY_URL constant", /\bUPSTREAM_REPOSITORY_URL\b/],
    ["upstreamProject section", /settings\.about\.upstreamProject/],
    ["originalRepository button", /settings\.about\.originalRepository/],
    ["Quill / yicheng47 attribution in UI", /yicheng47|quill/i],
    ["GitFork unused icon", /\bGitFork\b/],
  ];

  for (const [label, pattern] of forbiddenPatterns) {
    assert.doesNotMatch(aboutSource, pattern, `AboutSettings.tsx must not contain ${label}`);
  }

  // Tagline and build diagnostics card are removed from AboutSettings.
  const removedAboutPatterns: Array<[string, RegExp]> = [
    ["tagline i18n key", /settings\.about\.description/],
    ["commit i18n key", /settings\.about\.commit/],
    ["channel i18n key", /settings\.about\.channel/],
    ["buildDate i18n key", /settings\.about\.buildDate/],
    ["copyDiagnostics i18n key", /settings\.about\.copyDiagnostics/],
    ["copied i18n key", /settings\.about\.copied/],
    ["copyDiagnostics handler", /\bcopyDiagnostics\b/],
    ["COPIED_FEEDBACK_MS import", /\bCOPIED_FEEDBACK_MS\b/],
    ["buildInfo.commit usage", /buildInfo\.commit/],
    ["buildInfo.built_at usage", /buildInfo\.built_at/],
    ["buildInfo.channel usage", /buildInfo\.channel/],
    ["buildInfo.bundle_identifier usage", /buildInfo\.bundle_identifier/],
    ["unused Copy or Check icon import", /import\s*\{[^}]*\b(?:Copy|Check)\b[^}]*\}\s*from\s*"\.\.\/icons\.ts"/],
    ["unused Copy or Check icon JSX", /<(?:Copy|Check)\b/],
  ];

  for (const [label, pattern] of removedAboutPatterns) {
    assert.doesNotMatch(aboutSource, pattern, `AboutSettings.tsx must not contain ${label}`);
  }

  // Version badge still loads from app_build_info and Check for Updates stays gated on hasUpdater.
  assert.match(aboutSource, /invoke<BuildInfo>\("app_build_info"\)/);
  assert.match(aboutSource, /v\{buildInfo\?\.version \?\? "\.\.\."\}/);
  assert.match(aboutSource, /\{platformCaps\.hasUpdater && \(/);

  // Updated section heading and link labels in both locales.
  assert.equal(zhLocale["settings.about.currentVersion"], "项目与支持");
  assert.equal(enLocale["settings.about.currentVersion"], "Project & support");
  assert.equal(zhLocale["settings.about.releases"], "更新日志");
  assert.equal(enLocale["settings.about.releases"], "Release notes");
  assert.equal(zhLocale["settings.about.documentation"], "使用说明");
  assert.equal(enLocale["settings.about.documentation"], "User guide");

  // Report an issue keeps pointing to OA-Creation/lantern GitHub Issues.
  assert.match(aboutSource, /const CURRENT_REPOSITORY_URL = "https:\/\/github\.com\/OA-Creation\/lantern";/);
  assert.match(aboutSource, /const CURRENT_ISSUES_URL = `\$\{CURRENT_REPOSITORY_URL\}\/issues`;/);
  assert.match(aboutSource, /onClick=\{\(\) => open\(CURRENT_ISSUES_URL\)\}/);
  assert.match(aboutSource, /t\("settings\.about\.issues"\)/);

  // License row stays clean MIT without upstream fork label, and word-frequency attribution stays intact.
  assert.match(aboutSource, /<span className="text-caption text-text-muted">MIT<\/span>/);
  assert.match(aboutSource, /CC BY 3\.0 · Google Books Ngram/);

  // Upstream attribution remains preserved in README.md.
  assert.match(readmeSource, /quill/i);
});
