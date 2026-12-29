// @browser-test
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { assertSafeTestDataDir } from "../scripts/lib/test-data-guard.mjs";
import { buildHeadlessChromeArgs, findHeadlessChromium } from "./headless-chrome-helper.ts";

test("a book page left open offers the chapters once the book has been read", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lantern-chapter-choice-"));
  assertSafeTestDataDir(dir);
  t.after(() => rmSync(dir, { recursive: true }));
  await build({
    bundle: true, jsx: "automatic", outfile: join(dir, "fixture.js"),
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
    stdin: {
      loader: "tsx", resolveDir: process.cwd(),
      contents: `
        import { createRoot } from "react-dom/client";
        import { mockIPC } from "@tauri-apps/api/mocks";
        import { emit } from "@tauri-apps/api/event";
        import { useChapterChoice } from "./src/hooks/usePrepareBook";

        let count = 0, asked = 0, slow = 0;
        mockIPC((command) => {
          if (command !== "get_book_chapter_choice") return null;
          asked += 1;
          const choice = { count, pages: false };
          return slow ? new Promise((resolve) => setTimeout(() => resolve(choice), slow)) : choice;
        }, { shouldMockEvents: true });

        let now;
        function Page() { now = useChapterChoice("b"); return null; }
        const root = createRoot(document.getElementById("app"));
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        (async () => {
          root.render(<Page />);
          await sleep(100);
          const before = now?.count;
          // What the backend says when a book has been read. The book has no
          // status of its own yet, so nothing else on the page changes.
          count = 136;
          await emit("shelf-auto-status", { bookId: "another" });
          await sleep(100);
          const other = asked;
          await emit("shelf-auto-status", { bookId: "b" });
          await sleep(100);
          const after = now?.count;
          // An older answer that comes late doesn't replace a newer one.
          slow = 200; count = 1;
          await emit("shelf-auto-status", { bookId: "b" });
          slow = 0; count = 9;
          await emit("shelf-auto-status", { bookId: "b" });
          await sleep(400);
          const late = now?.count;
          root.unmount();
          await sleep(50);
          const left = asked;
          await emit("shelf-auto-status", { bookId: "b" });
          await sleep(100);
          return { before, other, after, late, afterLeaving: asked - left };
        })().catch((error) => String(error)).then((result) => { document.body.textContent = JSON.stringify(result); });
      `,
    },
  });
  const page = join(dir, "index.html");
  writeFileSync(page, '<!doctype html><meta charset="utf-8"><body><div id="app"></div><script src="fixture.js"></script></body>');
  const args = buildHeadlessChromeArgs(join(dir, "profile"))
    .filter((arg) => !arg.startsWith("--remote-debugging-port") && arg !== "about:blank");
  const output = spawnSync(
    findHeadlessChromium(),
    [...args, "--virtual-time-budget=8000", "--dump-dom", pathToFileURL(page).href],
    { encoding: "utf8", timeout: 30000 },
  );
  assert.equal(output.status, 0, output.stderr);
  const body = output.stdout.match(/<body[^>]*>([{"].*)<\/body>/s)?.[1];
  assert.ok(body, output.stderr + output.stdout.slice(-1500));
  assert.deepEqual(JSON.parse(body), { before: 0, other: 1, after: 136, late: 9, afterLeaving: 0 });
});
