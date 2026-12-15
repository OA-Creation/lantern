#!/usr/bin/env node
/**
 * Headless tests and scripts never hardcode macOS Google Chrome.app or Playwright channel: "chrome".
 *
 * Launching `/Applications/Google Chrome.app` with `--headless` makes macOS
 * LaunchServices believe Chrome is still running after the user quits it,
 * preventing Dock clicks from opening a window. Use `scripts/headless-browser.mjs`
 * (Playwright's `chromium_headless_shell` / Chromium on macOS; Linux fallback in CI).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const SCAN_ROOTS = ["scripts/", "tests/", "harness/", "src/", ".github/"];
const ALLOWED_FILES = new Set([
  "scripts/check-headless-browser.mjs",
  "scripts/headless-browser.mjs",
  "tests/headless-browser-resolver.test.ts",
]);

const FORBIDDEN_PATTERNS = [
  {
    id: "macos-chrome-app",
    regex: /\/Applications\/Google Chrome(?: (?:Canary|Beta|Dev))?\.app\b/i,
    why: "hardcodes macOS system Google Chrome.app — use findHeadlessChromium() from scripts/headless-browser.mjs instead",
  },
  {
    id: "macos-system-browser-app",
    regex: /\/Applications\/(?:Chromium|Brave Browser)\.app\b/i,
    why: "hardcodes a macOS /Applications/*.app browser — use findHeadlessChromium() from scripts/headless-browser.mjs instead",
  },
  {
    id: "playwright-chrome-channel",
    regex: /\bchannel\s*:\s*["']chrome(?:-beta|-dev|-canary)?["']/,
    why: "Playwright channel: 'chrome' launches macOS system Google Chrome.app — omit channel to use Playwright's bundled Chromium",
  },
];

export function scanSource(source, relPath) {
  const findings = [];
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.regex.test(line)) {
        findings.push({
          file: relPath,
          line: i + 1,
          rule: rule.id,
          why: rule.why,
          text: line.trim(),
        });
      }
    }
  }
  return findings;
}

function listFiles(root = ROOT) {
  const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return out
    .split("\0")
    .filter((f) => f && SCAN_ROOTS.some((prefix) => f.startsWith(prefix)))
    .filter((f) => !ALLOWED_FILES.has(f))
    .filter((f) => !f.includes("/archive/"))
    .filter((f) => /\.(?:[cm]?[jt]sx?|sh|py|ya?ml)$/.test(f))
    .filter((f) => existsSync(join(root, f)));
}

export function checkHeadlessBrowserUsage(root = ROOT) {
  const findings = [];
  for (const relPath of listFiles(root)) {
    const source = readFileSync(join(root, relPath), "utf8");
    findings.push(...scanSource(source, relPath));
  }
  return findings;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const findings = checkHeadlessBrowserUsage(ROOT);
  if (findings.length > 0) {
    console.error("Forbidden system Chrome.app headless browser reference(s) found:");
    for (const f of findings) {
      console.error(`  ${f.file}:${f.line} [${f.rule}] ${f.why}\n    ${f.text}`);
    }
    process.exit(1);
  }
}
