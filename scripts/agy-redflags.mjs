#!/usr/bin/env node
// Red-flag screen for changes drafted by a coding agent (Antigravity `agy`).
//
// Runs in the agent's worktree before the change is committed. It costs no model
// tokens: it reads `git diff` and flags the patterns that let a change pass its own
// tests without being right, or that need a reviewer from another vendor.
// Exit 0 = no flags (queue as usual); exit 1 = flags (Claude reads the diff).
//
// Usage: node scripts/agy-redflags.mjs [--base origin/main] [--allow 'src/a/**,tests/a*']
//                                       [--max-lines 400] [--json]
// Why: docs/guide/checks.md ("Agent-drafted changes")

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const TEST_FILE = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)src-tauri\/tests\//;
const CONFIG_FILE = [
  /^\.github\//,
  /^eslint\.config\./,
  /(^|\/)tsconfig[^/]*\.json$/,
  /^package\.json$/,
  /(^|\/)Cargo\.toml$/,
  /(^|\/)(clippy|rustfmt|\.rustfmt)\.toml$/,
  /^scripts\/check-/,
  /^scripts\/[^/]*allowlist[^/]*\.json$/,
  /^scripts\/(design-baseline|doc-drift)\.json$/,
  /^scripts\/agy-redflags\.mjs$/,
  /(^|\/)(package-lock\.json|Cargo\.lock)$/,
];
const HIGH_RISK = [
  [/^src-tauri\/src\/sync\//, "sync"],
  [/^src-tauri\/migrations\//, "database migration"],
  [/^src-tauri\/src\/(backup|restore|reset|db)\.rs$/, "data structure / backup"],
  [/^src-tauri\/src\/commands\/library_backup\.rs$/, "backup / import-export"],
  [/^src-tauri\/src\/(secrets|credential_sync)\.rs$|^src-tauri\/src\/credential_sync\//, "credentials"],
  [/(^|\/)[^/]*(credential|secret|oauth|api[-_]?key)[^/]*$/i, "credentials"],
  [/^src\/services\/sync[^/]*|^src\/[^/]*\/sync\//, "sync"],
];
// A removed line that asserted something.
const ASSERTION = /\b(assert(_eq|_ne|_matches)?!?|expect)\s*[(.]|#\[(tokio::)?test\]|\b(it|test|describe)\s*\(/;
// An added line that switches a check off.
const SKIP = [
  /\b(it|test|describe)\.(skip|todo|only)\s*\(/,
  /\{\s*skip\s*:\s*true/,
  /#\[ignore\b/,
  /\/\/\s*@ts-(ignore|nocheck|expect-error)/,
  /eslint-disable/,
  /#\[allow\(/,
  /type-scale-exempt/,
];

/** Glob with `*` (no slash) and `**` (any depth). */
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      re += ".*";
      i++;
      if (glob[i + 1] === "/") i++;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/**
 * @param {{files: {status: string, path: string, added: number, deleted: number}[],
 *          patch: string, allow?: string[], maxLines?: number}} input
 * @returns {{kind: string, path?: string, detail: string}[]}
 */
export function findRedFlags({ files, patch, allow = [], maxLines = 400 }) {
  const flags = [];
  const allowRe = allow.map(globToRegExp);
  let total = 0;
  for (const f of files) {
    total += f.added + f.deleted;
    if (TEST_FILE.test(f.path) && f.status !== "A") {
      flags.push({ kind: f.status === "D" ? "test-deleted" : "test-changed", path: f.path,
        detail: "an existing test was changed or removed" });
    }
    if (CONFIG_FILE.some((re) => re.test(f.path))) {
      flags.push({ kind: "config-changed", path: f.path, detail: "CI, lint, type-check, build or lock config changed" });
    }
    for (const [re, area] of HIGH_RISK) {
      if (re.test(f.path)) {
        flags.push({ kind: "high-risk", path: f.path, detail: `${area}: needs a Claude review` });
        break;
      }
    }
    if (allowRe.length && !allowRe.some((re) => re.test(f.path))) {
      flags.push({ kind: "out-of-scope", path: f.path, detail: "not in the task's allowed files" });
    }
  }
  if (total > maxLines) {
    flags.push({ kind: "too-big", detail: `${total} changed lines (limit ${maxLines})` });
  }

  let current = "";
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++ ")) {
      current = line.slice(4).replace(/^b\//, "");
      continue;
    }
    if (line.startsWith("--- ")) continue;
    if (line.startsWith("-") && ASSERTION.test(line)) {
      flags.push({ kind: "assertion-removed", path: current, detail: line.slice(1).trim().slice(0, 120) });
    } else if (line.startsWith("+") && SKIP.some((re) => re.test(line))) {
      flags.push({ kind: "check-disabled", path: current, detail: line.slice(1).trim().slice(0, 120) });
    }
  }
  return flags;
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

/** Working tree (committed or not, plus untracked files) against the merge base with `base`. */
export function collectDiff(base) {
  const from = git(["merge-base", base, "HEAD"]).trim();
  const files = new Map();
  for (const line of git(["diff", "--name-status", "--no-renames", from]).split("\n").filter(Boolean)) {
    const [status, path] = line.split("\t");
    files.set(path, { status: status[0], path, added: 0, deleted: 0 });
  }
  for (const line of git(["diff", "--numstat", "--no-renames", from]).split("\n").filter(Boolean)) {
    const [a, d, path] = line.split("\t");
    const f = files.get(path);
    if (f) Object.assign(f, { added: Number(a) || 0, deleted: Number(d) || 0 });
  }
  let patch = git(["diff", "-U0", "--no-renames", from]);
  for (const path of git(["ls-files", "--others", "--exclude-standard"]).split("\n").filter(Boolean)) {
    if (/^(TASK|RESULT)\.md$/.test(path)) continue;
    let text = "";
    try { text = readFileSync(path, "utf8"); } catch { /* unreadable: count as one line */ }
    const lines = text.split("\n");
    files.set(path, { status: "A", path, added: lines.length, deleted: 0 });
    patch += `\n+++ b/${path}\n${lines.map((l) => `+${l}`).join("\n")}`;
  }
  return { files: [...files.values()], patch };
}

function parseArgs(argv) {
  const out = { base: "origin/main", allow: [], maxLines: 400, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--base") out.base = argv[++i];
    else if (a === "--allow") out.allow = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--max-lines") out.maxLines = Number(argv[++i]);
    else if (a === "--json") out.json = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = parseArgs(process.argv.slice(2));
  const flags = findRedFlags({ ...collectDiff(args.base), allow: args.allow, maxLines: args.maxLines });
  if (args.json) {
    console.log(JSON.stringify({ ok: flags.length === 0, flags }, null, 2));
  } else if (flags.length === 0) {
    console.log("agy-redflags: no flags");
  } else {
    console.log(`agy-redflags: ${flags.length} flag(s), Claude reads the diff before queueing`);
    for (const f of flags) console.log(`  [${f.kind}] ${f.path ?? ""}${f.path ? ": " : ""}${f.detail}`);
  }
  process.exit(flags.length ? 1 : 0);
}
