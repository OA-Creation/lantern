"use strict";

/**
 * Capture key mobile transition & reader screenshots to motion-out/:
 *   - open-mid-<engine>-<tag>.png      (mid-frame of book-open transition)
 *   - reader-first-<engine>-<tag>.png  (reader first screen after open)
 *   - turn-mid-<engine>-<tag>.png      (mid-frame of paginated page turn)
 *   - close-mid-<engine>-<tag>.png     (mid-frame of book-close transition)
 *
 * Usage:
 *   BASE_URL=http://127.0.0.1:1441 PW_DIR=... PERF_BROWSER=chromium TAG=after node scripts/motion/shots.cjs
 */

const path = require("node:path");
const {
  ENGINE,
  BASE_URL,
  QUERY,
  READING_BOOK,
  ensureOutDir,
  sleep,
  launchBrowser,
  createMobileContext,
  mountTestEpubRoute,
  installMotionProbeInit,
  waitForReaderReady,
  waitForHomeShelf,
  dispatchChapterSwipe,
  triggerBookClose,
} = require("./lib.cjs");

const TAG = process.env.TAG || "after";

async function main() {
  const outDir = ensureOutDir();
  const browser = await launchBrowser();
  const context = await createMobileContext(browser);
  const page = await context.newPage();

  try {
    await mountTestEpubRoute(page);
    await page.addInitScript(installMotionProbeInit, {
      settings: { reading_mode: "paginated", page_turn_animation: "slide" },
      clearStartCfi: true,
    });

    await page.goto(`${BASE_URL}/${QUERY}`, { waitUntil: "load" });
    await waitForHomeShelf(page);
    await sleep(1200);

    // 1. Open book mid-frame (~180ms into 460ms transition)
    const clickPromise = page.click(`[data-book-cover="${READING_BOOK}"]`);
    await sleep(180);
    const openMidPath = path.join(outDir, `open-mid-${ENGINE}-${TAG}.png`);
    await page.screenshot({ path: openMidPath });
    await clickPromise;

    // 2. Reader first screen
    await waitForReaderReady(page, 25000);
    await sleep(600);
    const readerFirstPath = path.join(outDir, `reader-first-${ENGINE}-${TAG}.png`);
    await page.screenshot({ path: readerFirstPath });

    // 3. Page turn mid-frame (during drag/settle)
    const swipePromise = dispatchChapterSwipe(page, {
      startX: 320,
      endX: 110,
      steps: 14,
      durationMs: 260,
    });
    await sleep(150);
    const turnMidPath = path.join(outDir, `turn-mid-${ENGINE}-${TAG}.png`);
    await page.screenshot({ path: turnMidPath });
    await swipePromise;
    await sleep(500);

    // 4. Close book mid-frame (~150ms into 380ms transition)
    const closePromise = triggerBookClose(page);
    await sleep(150);
    const closeMidPath = path.join(outDir, `close-mid-${ENGINE}-${TAG}.png`);
    await page.screenshot({ path: closeMidPath });
    await closePromise;
    await waitForHomeShelf(page, 15000);

    console.log("Captured screenshots:");
    for (const p of [openMidPath, readerFirstPath, turnMidPath, closeMidPath]) {
      console.log(`  ${p}`);
    }
  } finally {
    await context.close();
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
