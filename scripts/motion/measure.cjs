"use strict";

/**
 * Mobile smoothness baseline / verification measurement probe.
 *
 * Measures (iPhone 393x812, dpr=3, hasTouch, ?platform=ios&lang=zh):
 *   1. book-open view transition actual duration, update wait, ready/finished status, long tasks
 *   2. book-close view transition freeze (updateDone), animation duration, worst rAF frame gap, long tasks
 *   3. EPUB paginated slide drag + settle: rAF frame gaps (p50/p95/max), jank frames, long tasks
 *   4. EPUB paginated cover (View Transition) turn: rAF frame gaps & long tasks
 *   5. EPUB scrolling mode vertical drag: rAF frame gaps & long tasks
 *
 * Each metric runs >= 5 iterations (RUNS=5 default) and aggregates medians.
 * Writes JSON to motion-out/measure-<engine>-<tag>.json.
 *
 * Usage:
 *   BASE_URL=http://127.0.0.1:1441 PW_DIR=... PERF_BROWSER=chromium TAG=before node scripts/motion/measure.cjs
 *   BASE_URL=http://127.0.0.1:1441 PW_DIR=... PERF_BROWSER=webkit   TAG=before node scripts/motion/measure.cjs
 */

const fs = require("node:fs");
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
  inspectAlignment,
  triggerBookClose,
  median,
  summarizeFrameGaps,
} = require("./lib.cjs");

const RUNS = Math.max(5, Number(process.env.RUNS || 5));
const TAG = process.env.TAG || "before";

async function createPage(browser, settings = {}) {
  const context = await createMobileContext(browser);
  const page = await context.newPage();
  await mountTestEpubRoute(page);
  await page.addInitScript(installMotionProbeInit, { settings, clearStartCfi: true });
  return { context, page };
}

async function measureBookOpenAndClose(browser) {
  const openRuns = [];
  const closeRuns = [];

  const { context, page } = await createPage(browser, {
    reading_mode: "paginated",
    page_turn_animation: "slide",
  });

  try {
    await page.goto(`${BASE_URL}/${QUERY}`, { waitUntil: "load" });
    await waitForHomeShelf(page);
    // Let idle Reader.preload() settle so open runs reflect steady-state phone usage
    await sleep(1500);

    for (let i = 0; i < RUNS; i += 1) {
      // --- 1. BOOK OPEN ---
      await page.evaluate(() => {
        globalThis.__LONG__.length = 0;
        globalThis.__MOTION_VT__.length = 0;
        globalThis.__MOTION_RAF__.start();
      });

      const tClick = Date.now();
      await page.click(`[data-book-cover="${READING_BOOK}"]`);
      const ready = await waitForReaderReady(page, 20000);
      await sleep(700); // allow full 460ms view transition to finish or abort

      const openData = await page.evaluate(() => {
        const gaps = globalThis.__MOTION_RAF__.stop();
        const vt = globalThis.__MOTION_VT__.find((e) => e.routeMotionStart === "book-open") || globalThis.__MOTION_VT__[0] || null;
        const longTasks = globalThis.__LONG__.map((l) => Number(l.dur.toFixed(1)));
        return { gaps, vt, longTasks };
      });
      const openElapsedMs = Date.now() - tClick;

      const vt = openData.vt;
      const openSummary = {
        run: i + 1,
        readerReady: ready,
        wallReadyAndSettleMs: openElapsedMs,
        hasViewTransition: Boolean(vt),
        updateWaitMs: vt && vt.updateDoneAt != null ? Number((vt.updateDoneAt - vt.startAt).toFixed(1)) : null,
        readyMs: vt && vt.readyAt != null ? Number((vt.readyAt - vt.startAt).toFixed(1)) : null,
        actualDurationMs: vt && vt.finishedAt != null ? Number((vt.finishedAt - vt.startAt).toFixed(1)) : null,
        animDurationMs:
          vt && vt.finishedAt != null && vt.readyAt != null
            ? Number((vt.finishedAt - vt.readyAt).toFixed(1))
            : null,
        skipped: vt?.skipped ?? false,
        readyError: vt?.readyError ?? null,
        finishedError: vt?.finishedError ?? null,
        frames: summarizeFrameGaps(openData.gaps),
        longTaskCount: openData.longTasks.length,
        longTaskTotalMs: Number(openData.longTasks.reduce((a, b) => a + b, 0).toFixed(1)),
        longTaskMaxMs: openData.longTasks.length ? Math.max(...openData.longTasks) : 0,
      };
      openRuns.push(openSummary);

      // --- 2. BOOK CLOSE ---
      await sleep(300);
      await page.evaluate(() => {
        globalThis.__LONG__.length = 0;
        globalThis.__MOTION_VT__.length = 0;
        globalThis.__MOTION_RAF__.start();
      });

      const clickedClose = await triggerBookClose(page);
      await waitForHomeShelf(page, 15000);
      await sleep(700); // allow full 380ms book-close transition

      const closeData = await page.evaluate(() => {
        const gaps = globalThis.__MOTION_RAF__.stop();
        const vt = globalThis.__MOTION_VT__.find((e) => e.routeMotionStart === "book-close") || globalThis.__MOTION_VT__[0] || null;
        const longTasks = globalThis.__LONG__.map((l) => Number(l.dur.toFixed(1)));
        return { gaps, vt, longTasks };
      });

      const cvt = closeData.vt;
      const closeSummary = {
        run: i + 1,
        triggered: clickedClose,
        hasViewTransition: Boolean(cvt),
        degradedToPop: cvt ? cvt.routeMotionAfterUpdate === "pop" : null,
        freezeUpdateMs: cvt && cvt.updateDoneAt != null ? Number((cvt.updateDoneAt - cvt.startAt).toFixed(1)) : null,
        readyMs: cvt && cvt.readyAt != null ? Number((cvt.readyAt - cvt.startAt).toFixed(1)) : null,
        actualDurationMs: cvt && cvt.finishedAt != null ? Number((cvt.finishedAt - cvt.startAt).toFixed(1)) : null,
        animDurationMs:
          cvt && cvt.finishedAt != null && cvt.readyAt != null
            ? Number((cvt.finishedAt - cvt.readyAt).toFixed(1))
            : null,
        skipped: cvt?.skipped ?? false,
        readyError: cvt?.readyError ?? null,
        finishedError: cvt?.finishedError ?? null,
        frames: summarizeFrameGaps(closeData.gaps),
        longTaskCount: closeData.longTasks.length,
        longTaskTotalMs: Number(closeData.longTasks.reduce((a, b) => a + b, 0).toFixed(1)),
        longTaskMaxMs: closeData.longTasks.length ? Math.max(...closeData.longTasks) : 0,
      };
      closeRuns.push(closeSummary);
      await sleep(300);
    }
  } finally {
    await context.close();
  }

  return {
    bookOpen: {
      runs: openRuns,
      median: {
        updateWaitMs: median(openRuns.map((r) => r.updateWaitMs)),
        actualDurationMs: median(openRuns.map((r) => r.actualDurationMs)),
        animDurationMs: median(openRuns.map((r) => r.animDurationMs)),
        frameMaxMs: median(openRuns.map((r) => r.frames.max)),
        longTaskTotalMs: median(openRuns.map((r) => r.longTaskTotalMs)),
      },
    },
    bookClose: {
      runs: closeRuns,
      median: {
        freezeUpdateMs: median(closeRuns.map((r) => r.freezeUpdateMs)),
        actualDurationMs: median(closeRuns.map((r) => r.actualDurationMs)),
        animDurationMs: median(closeRuns.map((r) => r.animDurationMs)),
        frameMaxMs: median(closeRuns.map((r) => r.frames.max)),
        frameP95Ms: median(closeRuns.map((r) => r.frames.p95)),
        longTaskTotalMs: median(closeRuns.map((r) => r.longTaskTotalMs)),
      },
    },
  };
}

async function measurePaginatedTurns(browser, animation) {
  const runs = [];
  const { context, page } = await createPage(browser, {
    reading_mode: "paginated",
    page_turn_animation: animation,
  });

  try {
    await page.goto(`${BASE_URL}/reader/${READING_BOOK}${QUERY}`, { waitUntil: "load" });
    await waitForReaderReady(page, 25000);
    await sleep(600);

    for (let i = 0; i < RUNS; i += 1) {
      const before = await inspectAlignment(page);
      await page.evaluate(() => {
        globalThis.__LONG__.length = 0;
        globalThis.__MOTION_VT__.length = 0;
        globalThis.__MOTION_RAF__.start();
      });

      if (animation === "slide") {
        // Real finger drag + release in paginated slide mode
        await dispatchChapterSwipe(page, {
          startX: 320,
          endX: 90,
          startY: 420,
          endY: 420,
          steps: 14,
          durationMs: 210,
        });
      } else {
        // Cover / non-slide uses view transition on turn
        await dispatchChapterSwipe(page, {
          startX: 320,
          endX: 140,
          startY: 420,
          endY: 420,
          steps: 8,
          durationMs: 120,
        });
      }

      await sleep(550); // wait for 260ms/340ms settle animation + relocate React updates

      const data = await page.evaluate(() => {
        const gaps = globalThis.__MOTION_RAF__.stop();
        const longTasks = globalThis.__LONG__.map((l) => Number(l.dur.toFixed(1)));
        const vt = globalThis.__MOTION_VT__.slice();
        return { gaps, longTasks, vtCount: vt.length };
      });
      const after = await inspectAlignment(page);

      runs.push({
        run: i + 1,
        pageBefore: before.page,
        pageAfter: after.page,
        pageDelta:
          typeof before.page === "number" && typeof after.page === "number"
            ? after.page - before.page
            : null,
        modResidualPx: after.modResidualPx,
        misaligned: after.misaligned,
        vtCount: data.vtCount,
        frames: summarizeFrameGaps(data.gaps),
        longTaskCount: data.longTasks.length,
        longTaskTotalMs: Number(data.longTasks.reduce((a, b) => a + b, 0).toFixed(1)),
        longTaskMaxMs: data.longTasks.length ? Math.max(...data.longTasks) : 0,
      });
      await sleep(200);
    }
  } finally {
    await context.close();
  }

  return {
    animation,
    runs,
    median: {
      frameP50Ms: median(runs.map((r) => r.frames.p50)),
      frameP95Ms: median(runs.map((r) => r.frames.p95)),
      frameMaxMs: median(runs.map((r) => r.frames.max)),
      jankOver33ms: median(runs.map((r) => r.frames.over33ms)),
      longTaskCount: median(runs.map((r) => r.longTaskCount)),
      longTaskTotalMs: median(runs.map((r) => r.longTaskTotalMs)),
      pageDelta: median(runs.map((r) => r.pageDelta)),
    },
  };
}

async function measureScrollMode(browser) {
  const runs = [];
  const { context, page } = await createPage(browser, {
    reading_mode: "scrolling",
  });

  try {
    await page.goto(`${BASE_URL}/reader/${READING_BOOK}${QUERY}`, { waitUntil: "load" });
    await waitForReaderReady(page, 25000);
    await sleep(600);

    for (let i = 0; i < RUNS; i += 1) {
      await page.evaluate(() => {
        globalThis.__LONG__.length = 0;
        globalThis.__MOTION_RAF__.start();
      });

      // Scroll inside paginator's `#container` (which owns vertical overflow in scrolled flow)
      const moved = await page.evaluate(async () => {
        const view = document.querySelector("foliate-view");
        const shadow = view?.renderer ? globalThis.__MOTION_SHADOWS__?.get(view.renderer) : null;
        const container = shadow?.getElementById?.("container");
        if (!container) return { ok: false, before: 0, after: 0 };
        const before = container.scrollTop;
        for (let step = 0; step < 18; step += 1) {
          container.scrollTop += 24;
          await new Promise((r) => requestAnimationFrame(r));
        }
        return { ok: true, before, after: container.scrollTop };
      });

      await sleep(400); // cover debounced 250ms scroll relocate + React commit
      const data = await page.evaluate(() => {
        const gaps = globalThis.__MOTION_RAF__.stop();
        const longTasks = globalThis.__LONG__.map((l) => Number(l.dur.toFixed(1)));
        return { gaps, longTasks };
      });

      runs.push({
        run: i + 1,
        scrolledPx: moved.after - moved.before,
        frames: summarizeFrameGaps(data.gaps),
        longTaskCount: data.longTasks.length,
        longTaskTotalMs: Number(data.longTasks.reduce((a, b) => a + b, 0).toFixed(1)),
        longTaskMaxMs: data.longTasks.length ? Math.max(...data.longTasks) : 0,
      });
    }
  } finally {
    await context.close();
  }

  return {
    runs,
    median: {
      frameP50Ms: median(runs.map((r) => r.frames.p50)),
      frameP95Ms: median(runs.map((r) => r.frames.p95)),
      frameMaxMs: median(runs.map((r) => r.frames.max)),
      jankOver33ms: median(runs.map((r) => r.frames.over33ms)),
      longTaskCount: median(runs.map((r) => r.longTaskCount)),
      longTaskTotalMs: median(runs.map((r) => r.longTaskTotalMs)),
    },
  };
}

async function main() {
  ensureOutDir();
  const browser = await launchBrowser();
  try {
    const openClose = await measureBookOpenAndClose(browser);
    const paginatedSlide = await measurePaginatedTurns(browser, "slide");
    const paginatedCover = await measurePaginatedTurns(browser, "cover");
    const scrollMode = await measureScrollMode(browser);

    const report = {
      tag: TAG,
      engine: ENGINE,
      baseUrl: BASE_URL,
      viewport: { width: 393, height: 812, dpr: 3 },
      runsPerMetric: RUNS,
      recordedAt: new Date().toISOString(),
      bookOpen: openClose.bookOpen,
      bookClose: openClose.bookClose,
      paginatedSlide,
      paginatedCover,
      scrollMode,
    };

    const outPath = path.join(ensureOutDir(), `measure-${ENGINE}-${TAG}.json`);
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
    console.log(`Wrote ${outPath}`);
    console.log(
      JSON.stringify(
        {
          tag: TAG,
          engine: ENGINE,
          bookOpen: report.bookOpen.median,
          bookClose: report.bookClose.median,
          paginatedSlide: report.paginatedSlide.median,
          paginatedCover: report.paginatedCover.median,
          scrollMode: report.scrollMode.median,
        },
        null,
        2,
      ),
    );
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
