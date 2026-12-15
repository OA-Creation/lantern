#!/usr/bin/env node
/**
 * Fetch or verify the three public-domain Project Gutenberg EPUBs used by the
 * 90-question recall regression gate (`scripts/recall-eval/`).
 *
 * Books are kept out of git and cached locally (default:
 * `~/.cache/lantern-recall-eval/books`) with pinned SHA-256 verification.
 *
 * Resolution order for each book:
 *   1. Already present in `--books-dir` (or `$RECALL_EVAL_BOOKS`) with valid ZIP header + SHA-256
 *   2. Local mirror directory passed via `--local-dir` (or `$RECALL_EVAL_LOCAL_BOOKS`)
 *   3. GitHub Release `test-assets-v1` via `gh release download` (if `gh` is available)
 *   4. Project Gutenberg direct download URLs
 *
 * Usage:
 *   node scripts/recall-eval/fetch-books.mjs [--books-dir <dir>] [--local-dir <dir>] [--allow-unverified] [--quiet]
 */

import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RELEASE_TAG = "test-assets-v1";
export const DEFAULT_REPO = process.env.GITHUB_REPOSITORY || "OA-Creation/lantern";
export const DEFAULT_BOOKS_DIR =
  process.env.RECALL_EVAL_BOOKS || path.join(os.homedir(), ".cache", "lantern-recall-eval", "books");

export const BOOKS = [
  {
    id: "pg1342",
    filename: "pg1342.epub",
    title: "Pride and Prejudice",
    sha256: "cb0d439ee71c4a14f18249759ad5bf1f753b201a298ccb0b10b53536bf5818b6",
    urls: [
      "https://www.gutenberg.org/cache/epub/1342/pg1342.epub",
      "https://www.gutenberg.org/ebooks/1342.epub.noimages",
    ],
  },
  {
    id: "pg1661",
    filename: "pg1661.epub",
    title: "The Adventures of Sherlock Holmes",
    sha256: "4297c84d55d638fd50ed99bb33b1221eac354c56460d9b612bbd033f498ecf77",
    urls: [
      "https://www.gutenberg.org/cache/epub/1661/pg1661.epub",
      "https://www.gutenberg.org/ebooks/1661.epub.noimages",
    ],
  },
  {
    id: "pg84",
    filename: "pg84.epub",
    title: "Frankenstein; or, The Modern Prometheus",
    sha256: "4af39abf2fce568360b493c01d3d1a1be8cdf01ab2d819cac58c32b9320af4d6",
    urls: [
      "https://www.gutenberg.org/cache/epub/84/pg84.epub",
      "https://www.gutenberg.org/ebooks/84.epub.noimages",
    ],
  },
];

export function isZipFile(filePath) {
  if (!fs.existsSync(filePath)) return false;
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size < 4) return false;
  const fd = fs.openSync(filePath, "r");
  try {
    const header = Buffer.alloc(2);
    const bytesRead = fs.readSync(fd, header, 0, 2, 0);
    return bytesRead === 2 && header[0] === 0x50 && header[1] === 0x4b; // "PK"
  } finally {
    fs.closeSync(fd);
  }
}

export function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function verifyBookFile(filePath, expectedSha256, allowUnverified) {
  if (!isZipFile(filePath)) {
    return { ok: false, reason: "not a valid EPUB/ZIP file" };
  }
  const actual = sha256File(filePath);
  if (actual === expectedSha256) {
    return { ok: true, sha256: actual, verified: true };
  }
  if (allowUnverified) {
    return {
      ok: true,
      sha256: actual,
      verified: false,
      reason: `sha256 mismatch (expected ${expectedSha256.slice(0, 12)}…, got ${actual.slice(0, 12)}…)`,
    };
  }
  return {
    ok: false,
    sha256: actual,
    reason: `sha256 mismatch (expected ${expectedSha256}, got ${actual})`,
  };
}

function tryCopyFromLocal(book, localDir, destPath, allowUnverified) {
  if (!localDir) return null;
  const candidate = path.join(localDir, book.filename);
  if (!fs.existsSync(candidate)) return null;
  const check = verifyBookFile(candidate, book.sha256, allowUnverified);
  if (!check.ok) return null;
  if (path.resolve(candidate) !== path.resolve(destPath)) {
    const tmp = `${destPath}.part.${process.pid}`;
    fs.copyFileSync(candidate, tmp);
    fs.renameSync(tmp, destPath);
  }
  return { source: `local:${localDir}`, verified: check.verified };
}

function tryDownloadFromRelease(book, destPath, allowUnverified, repo) {
  const probe = spawnSync("gh", ["--version"], { stdio: "ignore" });
  if (probe.error || probe.status !== 0) return null;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lantern-recall-book-"));
  try {
    const res = spawnSync(
      "gh",
      [
        "release",
        "download",
        RELEASE_TAG,
        "--repo",
        repo,
        "-p",
        book.filename,
        "-D",
        tmpDir,
        "--clobber",
      ],
      { stdio: "ignore", timeout: 60_000 },
    );
    if (res.error || res.status !== 0) return null;
    const downloaded = path.join(tmpDir, book.filename);
    const check = verifyBookFile(downloaded, book.sha256, allowUnverified);
    if (!check.ok) return null;
    const tmp = `${destPath}.part.${process.pid}`;
    fs.copyFileSync(downloaded, tmp);
    fs.renameSync(tmp, destPath);
    return { source: `release:${RELEASE_TAG}`, verified: check.verified };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function tryDownloadFromUrls(book, destPath, allowUnverified) {
  for (const url of book.urls) {
    const tmp = `${destPath}.part.${process.pid}`;
    try {
      const res = await fetch(url, {
        headers: { "user-agent": "Lantern-Recall-Eval/1.0" },
        redirect: "follow",
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(tmp, buf);
      const check = verifyBookFile(tmp, book.sha256, allowUnverified);
      if (!check.ok) {
        fs.rmSync(tmp, { force: true });
        continue;
      }
      fs.renameSync(tmp, destPath);
      return { source: url, verified: check.verified, warning: check.reason };
    } catch {
      fs.rmSync(tmp, { force: true });
    }
  }
  return null;
}

export async function ensureBooks({
  booksDir = DEFAULT_BOOKS_DIR,
  localDir = process.env.RECALL_EVAL_LOCAL_BOOKS || "",
  allowUnverified = false,
  skipNetwork = false,
  repo = DEFAULT_REPO,
  quiet = false,
} = {}) {
  const resolvedDir = path.resolve(booksDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  const results = [];

  for (const book of BOOKS) {
    const destPath = path.join(resolvedDir, book.filename);
    const existing = verifyBookFile(destPath, book.sha256, allowUnverified);
    if (existing.ok) {
      if (!quiet) {
        const note = existing.verified ? "verified" : `unverified: ${existing.reason}`;
        console.log(`[fetch-books] cached ${book.filename} (${note})`);
      }
      results.push({ id: book.id, path: destPath, source: "cache", verified: existing.verified });
      continue;
    }

    const fromLocal = tryCopyFromLocal(book, localDir, destPath, allowUnverified);
    if (fromLocal) {
      if (!quiet) {
        console.log(`[fetch-books] copied ${book.filename} (${fromLocal.source})`);
      }
      results.push({ id: book.id, path: destPath, ...fromLocal });
      continue;
    }

    if (skipNetwork) {
      throw new Error(
        `Missing or invalid ${book.filename} in ${resolvedDir} (${existing.reason}). Pass --books-dir <dir> or --local-dir <dir> pointing to a directory containing pg1342.epub, pg1661.epub, pg84.epub.`,
      );
    }

    const fromRelease = tryDownloadFromRelease(book, destPath, allowUnverified, repo);
    if (fromRelease) {
      if (!quiet) {
        console.log(`[fetch-books] fetched ${book.filename} (${fromRelease.source})`);
      }
      results.push({ id: book.id, path: destPath, ...fromRelease });
      continue;
    }

    const fromUrl = await tryDownloadFromUrls(book, destPath, allowUnverified);
    if (fromUrl) {
      if (!quiet) {
        const warn = fromUrl.warning ? ` [warn: ${fromUrl.warning}]` : "";
        console.log(`[fetch-books] fetched ${book.filename} (${fromUrl.source})${warn}`);
      }
      results.push({ id: book.id, path: destPath, ...fromUrl });
      continue;
    }

    throw new Error(
      `Could not fetch ${book.filename} (expected sha256 ${book.sha256}). ` +
        `Tried release "${RELEASE_TAG}" and Project Gutenberg URLs. ` +
        `If offline or if Gutenberg regenerated bytes, pass --books-dir <existing-dir>, --local-dir <dir>, or --allow-unverified.`,
    );
  }

  return { booksDir: resolvedDir, books: results };
}

function parseArgs(argv) {
  const opts = {
    booksDir: DEFAULT_BOOKS_DIR,
    localDir: process.env.RECALL_EVAL_LOCAL_BOOKS || "",
    allowUnverified: false,
    skipNetwork: false,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--books-dir" && i + 1 < argv.length) {
      opts.booksDir = argv[++i];
    } else if (arg === "--local-dir" && i + 1 < argv.length) {
      opts.localDir = argv[++i];
    } else if (arg === "--allow-unverified") {
      opts.allowUnverified = true;
    } else if (arg === "--offline") {
      opts.skipNetwork = true;
    } else if (arg === "--quiet") {
      opts.quiet = true;
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        [
          "Usage: node scripts/recall-eval/fetch-books.mjs [options]",
          "",
          "Options:",
          `  --books-dir <dir>     Target cache directory (default: ${DEFAULT_BOOKS_DIR})`,
          "  --local-dir <dir>     Copy verified EPUBs from an existing local directory before network",
          "  --offline             Do not attempt Release or Gutenberg downloads",
          "  --allow-unverified    Accept valid EPUBs even if Gutenberg changed archive bytes",
          "  --quiet               Suppress per-book progress output",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  ensureBooks(opts)
    .then(({ booksDir }) => {
      if (!opts.quiet) {
        console.log(`[fetch-books] ready: ${booksDir}`);
      }
    })
    .catch((err) => {
      console.error(`[fetch-books] error: ${err.message}`);
      process.exit(1);
    });
}
