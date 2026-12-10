import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import type { TFunction } from "i18next";
import type { Book } from "../src/hooks/useBooks.ts";
import type { ReplaceCandidate } from "../src/components/ReplaceBookDialog.tsx";

const REPO_ROOT = path.join(fileURLToPath(new URL(".", import.meta.url)), "..");

interface ReplaceDialogModule {
  hasDisplayAuthor: (author: string | null | undefined) => boolean;
  enqueueReplaceCandidates: (
    current: readonly ReplaceCandidate[],
    incoming: readonly ReplaceCandidate[] | undefined,
  ) => ReplaceCandidate[];
  formatReplaceActivityParts: (candidate: ReplaceCandidate, t: TFunction) => string[];
}

const bundled = await build({
  entryPoints: [path.join(REPO_ROOT, "src/components/ReplaceBookDialog.tsx")],
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  plugins: [
    {
      name: "stub-ui",
      setup(builder) {
        builder.onResolve({ filter: /^(react|react\/jsx-runtime|react-i18next|\.\/ui\/.*)$/ }, ({ path: p }) => ({
          path: p,
          namespace: "stub",
        }));
        builder.onLoad({ filter: /.*/, namespace: "stub" }, ({ path: p }) => {
          if (p === "react-i18next") {
            return { contents: "export const useTranslation = () => ({ t: (k) => k });" };
          }
          if (p === "react/jsx-runtime") {
            return { contents: "export const jsx = () => null; export const jsxs = () => null; export const Fragment = () => null;" };
          }
          return { contents: "export default function Stub() { return null; }" };
        });
      },
    },
  ],
});

function loadDialogHelpers(): ReplaceDialogModule {
  const mod = { exports: {} as ReplaceDialogModule };
  const evaluate = new Function("module", "exports", bundled.outputFiles[0].text) as (
    m: { exports: ReplaceDialogModule },
    e: ReplaceDialogModule,
  ) => void;
  evaluate(mod, mod.exports);
  return mod.exports;
}

const { hasDisplayAuthor, enqueueReplaceCandidates, formatReplaceActivityParts } =
  loadDialogHelpers();

function makeBook(overrides: Partial<Book> = {}): Book {
  return {
    id: "book-1",
    title: "Walden",
    author: "Henry David Thoreau",
    description: null,
    cover_path: null,
    file_path: "books/walden_book-1.epub",
    format: "epub",
    source_format: "epub",
    render_format: "epub",
    preparation_state: "ready",
    preparation_error: null,
    genre: null,
    pages: 18,
    status: "reading",
    progress: 42,
    current_cfi: "epubcfi(/6/4!/4/2)",
    created_at: 1_700_000_000_000,
    updated_at: 1_700_000_000_100,
    available: true,
    ...overrides,
  };
}

function makeCandidate(overrides: Partial<ReplaceCandidate> = {}): ReplaceCandidate {
  return {
    token: "tok-1",
    file_name: "Walden (Revised).epub",
    existing_book: makeBook(),
    incoming_title: "Walden",
    incoming_author: "Henry David Thoreau",
    highlight_count: 5,
    note_count: 2,
    ...overrides,
  };
}

const fakeT = ((key: string, opts?: Record<string, unknown>) => {
  switch (key) {
    case "import.replaceProgress":
      return `${opts?.progress}% read`;
    case "import.replaceHighlights":
      return `${opts?.count} highlights`;
    case "import.replaceNotes":
      return `${opts?.count} notes`;
    default:
      return key;
  }
}) as unknown as TFunction;

test("hasDisplayAuthor filters blank and placeholder author names", () => {
  assert.equal(hasDisplayAuthor("George Orwell"), true);
  assert.equal(hasDisplayAuthor("刘慈欣"), true);
  assert.equal(hasDisplayAuthor(""), false);
  assert.equal(hasDisplayAuthor("   "), false);
  assert.equal(hasDisplayAuthor(null), false);
  assert.equal(hasDisplayAuthor("Unknown Author"), false);
  assert.equal(hasDisplayAuthor("unknown"), false);
  assert.equal(hasDisplayAuthor("佚名"), false);
  assert.equal(hasDisplayAuthor("未知作者"), false);
});

test("enqueueReplaceCandidates appends unique candidates and deduplicates repeats", () => {
  const first = makeCandidate({ token: "tok-1", file_name: "Walden-v2.epub" });
  const sameToken = makeCandidate({ token: "tok-1", file_name: "Walden-v2.epub" });
  const sameBookAndFile = makeCandidate({ token: "tok-2", file_name: "Walden-v2.epub" });
  const otherBook = makeCandidate({
    token: "tok-3",
    file_name: "Dune-v2.epub",
    existing_book: makeBook({ id: "book-2", title: "Dune" }),
  });

  const q1 = enqueueReplaceCandidates([], [first]);
  assert.equal(q1.length, 1);

  const q2 = enqueueReplaceCandidates(q1, [sameToken, sameBookAndFile, otherBook]);
  assert.equal(q2.length, 2);
  assert.deepEqual(
    q2.map((item) => item.token),
    ["tok-1", "tok-3"],
  );
});

test("formatReplaceActivityParts summarizes non-zero progress, highlights, and notes", () => {
  const withAll = formatReplaceActivityParts(makeCandidate(), fakeT);
  assert.deepEqual(withAll, ["42% read", "5 highlights", "2 notes"]);

  const progressOnly = formatReplaceActivityParts(
    makeCandidate({ highlight_count: 0, note_count: 0 }),
    fakeT,
  );
  assert.deepEqual(progressOnly, ["42% read"]);

  const unreadEmpty = formatReplaceActivityParts(
    makeCandidate({
      existing_book: makeBook({ progress: 0, status: "unread" }),
      highlight_count: 0,
      note_count: 0,
    }),
    fakeT,
  );
  assert.deepEqual(unreadEmpty, []);
});

test("Home wires dialog import and book-import-finished candidates to resolve_book_replacement", () => {
  const home = readFileSync(path.join(REPO_ROOT, "src/pages/Home.tsx"), "utf8");
  assert.match(home, /resolve_book_replacement/);
  assert.match(home, /queueReplaceCandidates\(event\.payload\.replace_candidates\)/);
  assert.match(home, /queueReplaceCandidates\(result\.replace_candidates\)/);
  assert.match(home, /<ReplaceBookDialog/);
});

test("both locales define every replace-book i18n key", () => {
  const en = JSON.parse(readFileSync(path.join(REPO_ROOT, "src/i18n/en.json"), "utf8")) as Record<string, string>;
  const zh = JSON.parse(readFileSync(path.join(REPO_ROOT, "src/i18n/zh.json"), "utf8")) as Record<string, string>;

  const requiredKeys = [
    "import.replaceTitle",
    "import.replaceDescription",
    "import.replaceFile",
    "import.replaceProgress",
    "import.replaceHighlights_one",
    "import.replaceHighlights_other",
    "import.replaceNotes_one",
    "import.replaceNotes_other",
    "import.replaceNoActivity",
    "import.replaceConfirm",
    "import.replaceAsNew",
    "import.replaceDone",
    "import.replaceQueueCount",
    "import.replaceExpired",
  ];
  for (const key of requiredKeys) {
    assert.ok(typeof en[key] === "string" && en[key].length > 0, `missing en key: ${key}`);
    assert.ok(typeof zh[key] === "string" && zh[key].length > 0, `missing zh key: ${key}`);
  }
});
