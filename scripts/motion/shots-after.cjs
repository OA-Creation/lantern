"use strict";

/**
 * Capture post-change mobile motion filmstrips (393×812 @3x, ?platform=ios&lang=zh)
 * into `motion-out/after/` for maple's before/after visual verification:
 *
 *   motion-out/after/
 *     shelf-static.png
 *     reader-static.png
 *     book-open/book-open-01.png .. 08.png            (O3 轻抬快进, 280ms)
 *     book-close/book-close-01.png .. 08.png          (C1 飞回书架, 340ms)
 *     page-turn-p2-cover/page-turn-p2-cover-01..08.png (P2 覆盖, default)
 *     page-turn-p1-slide/page-turn-p1-slide-01..08.png (P1 滑动)
 *     page-turn-p3-light/page-turn-p3-light-01..08.png (P3 轻滑)
 *     manifest.json
 *
 * Usage:
 *   BASE_URL=http://127.0.0.1:1442 PW_DIR=... node scripts/motion/shots-after.cjs
 *   PERF_BROWSER=webkit BASE_URL=http://127.0.0.1:1442 PW_DIR=... node scripts/motion/shots-after.cjs
 */

const fs = require("node:fs");
const path = require("node:path");
const {
  ENGINE,
  QUERY,
  READING_BOOK,
  OUT_DIR,
  sleep,
  launchBrowser,
  createMobileContext,
  mountTestEpubRoute,
  installMotionProbeInit,
  waitForReaderReady,
  waitForHomeShelf,
  dispatchChapterSwipe,
  inspectAlignment,
  triggerBookClose,
  summarizeFrameGaps,
} = require("./lib.cjs");

const BASE_URL = (process.env.BASE_URL || "http://127.0.0.1:1442").replace(/\/+$/, "");
const AFTER_DIR = path.join(OUT_DIR, "after");

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function createFastCapturer(context, page) {
  if (ENGINE === "chromium") {
    try {
      const cdp = await context.newCDPSession(page);
      return {
        mode: "cdp",
        async snap(filePath) {
          const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
          fs.writeFileSync(filePath, Buffer.from(data, "base64"));
        },
        async close() {
          try {
            await cdp.detach();
          } catch {
            // ignore
          }
        },
      };
    } catch {
      // fall through to Playwright screenshot
    }
  }
  return {
    mode: "playwright",
    async snap(filePath) {
      await page.screenshot({ path: filePath, animations: "allow" });
    },
    async close() {},
  };
}

async function captureFilmstrip(capturer, dir, prefix, offsetsMs) {
  ensureDir(dir);
  const frames = [];
  const t0 = Date.now();
  for (let i = 0; i < offsetsMs.length; i += 1) {
    const target = t0 + offsetsMs[i];
    const waitMs = target - Date.now();
    if (waitMs > 0) await sleep(waitMs);
    const actualMs = Date.now() - t0;
    const file = `${prefix}-${String(i + 1).padStart(2, "0")}.png`;
    const fullPath = path.join(dir, file);
    await capturer.snap(fullPath);
    frames.push({
      index: i + 1,
      plannedMs: offsetsMs[i],
      actualMs,
      file: path.relative(AFTER_DIR, fullPath),
    });
  }
  return frames;
}

async function startRaf(page) {
  await page.evaluate(() => {
    globalThis.__MOTION_RAF__?.start?.();
  });
}

async function stopRaf(page) {
  const gaps = await page.evaluate(() => globalThis.__MOTION_RAF__?.stop?.() ?? []);
  return summarizeFrameGaps(gaps);
}

async function readVtLog(page) {
  return page.evaluate(() => (globalThis.__MOTION_VT__ || []).slice());
}

async function captureOpenAndClose(browser) {
  const context = await createMobileContext(browser);
  const page = await context.newPage();
  const capturer = await createFastCapturer(context, page);

  try {
    await mountTestEpubRoute(page);
    await page.addInitScript(installMotionProbeInit, {
      settings: { reading_mode: "paginated", page_turn_animation: "cover" },
      clearStartCfi: true,
    });

    await page.goto(`${BASE_URL}/${QUERY}`, { waitUntil: "load" });
    await waitForHomeShelf(page);
    await sleep(900);

    const shelfStaticPath = path.join(AFTER_DIR, "shelf-static.png");
    await capturer.snap(shelfStaticPath);

    // 1) O3 book-open filmstrip (280ms critically damped)
    const vtBeforeOpen = (await readVtLog(page)).length;
    await startRaf(page);
    const openAction = page.evaluate((bookId) => {
      const target =
        document.querySelector(`[data-book-cover="${bookId}"][data-cover-source="continue"]`)
        || document.querySelector(`[data-book-cover="${bookId}"]`);
      const clickable = target?.closest("button, a, [role='button']") || target;
      if (clickable) clickable.click();
      return Boolean(clickable);
    }, READING_BOOK);
    const openFrames = await captureFilmstrip(
      capturer,
      path.join(AFTER_DIR, "book-open"),
      "book-open",
      [0, 35, 70, 115, 165, 220, 285, 360],
    );
    const clickedCover = await openAction;
    const ready = await waitForReaderReady(page, 25000);
    await sleep(450);
    const openRaf = await stopRaf(page);
    const openVt = (await readVtLog(page)).slice(vtBeforeOpen);

    const readerStaticPath = path.join(AFTER_DIR, "reader-static.png");
    await capturer.snap(readerStaticPath);
    const readerAlign = await inspectAlignment(page);

    // 2) C1 book-close filmstrip (340ms shrink back to origin cover)
    const vtBeforeClose = (await readVtLog(page)).length;
    await startRaf(page);
    const closeAction = triggerBookClose(page);
    const closeFrames = await captureFilmstrip(
      capturer,
      path.join(AFTER_DIR, "book-close"),
      "book-close",
      [0, 40, 85, 140, 200, 265, 340, 430],
    );
    const closedTriggered = await closeAction;
    await waitForHomeShelf(page, 15000);
    await sleep(300);
    const closeRaf = await stopRaf(page);
    const closeVt = (await readVtLog(page)).slice(vtBeforeClose);

    return {
      captureMode: capturer.mode,
      shelfStatic: "shelf-static.png",
      readerStatic: "reader-static.png",
      bookOpen: {
        style: "O3",
        clickedCover,
        readerReady: ready,
        frames: openFrames,
        raf: openRaf,
        vt: openVt,
        settledAlignment: readerAlign,
      },
      bookClose: {
        style: "C1",
        triggered: closedTriggered,
        frames: closeFrames,
        raf: closeRaf,
        vt: closeVt,
      },
    };
  } finally {
    await capturer.close();
    await context.close();
  }
}

async function capturePageTurnStyle(browser, { style, dirName, label, tapCheck = false }) {
  const context = await createMobileContext(browser);
  const page = await context.newPage();
  const capturer = await createFastCapturer(context, page);

  try {
    await mountTestEpubRoute(page);
    await page.addInitScript(installMotionProbeInit, {
      settings: { reading_mode: "paginated", page_turn_animation: style },
      clearStartCfi: true,
    });

    await page.goto(`${BASE_URL}/reader/${READING_BOOK}${QUERY}`, { waitUntil: "load" });
    const ready = await waitForReaderReady(page, 25000);
    await sleep(500);

    const beforeAlign = await inspectAlignment(page);
    const vtBefore = (await readVtLog(page)).length;
    await startRaf(page);

    const swipePromise = dispatchChapterSwipe(page, {
      startX: 330,
      endX: 95,
      steps: 14,
      durationMs: 220,
    });
    const frames = await captureFilmstrip(
      capturer,
      path.join(AFTER_DIR, dirName),
      dirName,
      [0, 45, 95, 150, 210, 275, 360, 480],
    );
    const swipeResult = await swipePromise;
    await sleep(450);

    const afterAlign = await inspectAlignment(page);
    const raf = await stopRaf(page);
    const vtAfter = (await readVtLog(page)).slice(vtBefore);

    let programmaticTap = null;
    if (tapCheck) {
      const vtBeforeTap = (await readVtLog(page)).length;
      const beforeTap = await inspectAlignment(page);
      await startRaf(page);
      await page.keyboard.press("ArrowRight");
      await sleep(460);
      const tapRaf = await stopRaf(page);
      const afterTap = await inspectAlignment(page);
      const tapVt = (await readVtLog(page)).slice(vtBeforeTap);
      programmaticTap = {
        pageBefore: beforeTap.page,
        pageAfter: afterTap.page,
        vtCount: tapVt.length,
        modResidualPx: afterTap.modResidualPx,
        misaligned: afterTap.misaligned,
        raf: tapRaf,
      };
    }

    return {
      style,
      label,
      readerReady: ready,
      swipeOk: swipeResult.ok,
      pageBefore: beforeAlign.page,
      pageAfter: afterAlign.page,
      vtCount: vtAfter.length,
      modResidualPx: afterAlign.modResidualPx,
      misaligned: afterAlign.misaligned,
      raf,
      frames,
      ...(programmaticTap ? { programmaticTap } : {}),
    };
  } finally {
    await capturer.close();
    await context.close();
  }
}

async function main() {
  ensureDir(AFTER_DIR);
  const browser = await launchBrowser();

  try {
    const openClose = await captureOpenAndClose(browser);
    const p2Cover = await capturePageTurnStyle(browser, {
      style: "cover",
      dirName: "page-turn-p2-cover",
      label: "P2 覆盖（默认）",
    });
    const p1Slide = await capturePageTurnStyle(browser, {
      style: "slide",
      dirName: "page-turn-p1-slide",
      label: "P1 滑动",
      tapCheck: true,
    });
    const p3Light = await capturePageTurnStyle(browser, {
      style: "light",
      dirName: "page-turn-p3-light",
      label: "P3 轻滑",
    });

    const manifest = {
      capturedAt: new Date().toISOString(),
      engine: ENGINE,
      baseUrl: BASE_URL,
      query: QUERY,
      viewport: { width: 393, height: 812, deviceScaleFactor: 3 },
      ...openClose,
      pageTurns: {
        cover: p2Cover,
        slide: p1Slide,
        light: p3Light,
      },
    };

    const manifestPath = path.join(AFTER_DIR, "manifest.json");
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

    console.log(`Captured after-change filmstrips to ${AFTER_DIR}`);
    console.log(`  manifest: ${manifestPath}`);
    console.log(
      `  pageTurns vtCount: cover=${p2Cover.vtCount}, slide=${p1Slide.vtCount}, light=${p3Light.vtCount}`,
    );
    console.log(
      `  pageTurns misaligned: cover=${p2Cover.misaligned}, slide=${p1Slide.misaligned}, light=${p3Light.misaligned}`,
    );
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
