"use strict";

/**
 * Reproduction probe for mobile page-turn misalignment ("页面不在正中间 / 错位").
 *
 * Exercises:
 *   1. pointer_touch_conflict: single finger drag firing both pointer* (swipe-page-turn)
 *      and touch* (paginator.scrollBy + snap) in paginated slide mode.
 *   2. rapid_turns: rapid repeated turns faster than the 260ms settle animation.
 *   3. drag_touchcancel: drag ~95px then emit touchcancel (no touchend).
 *   4. mid_turn_interrupt: interrupt a 260ms turn animation at ~90ms with a tap or short drag.
 *   5. viewport_scale_drift_and_reopen: float visualViewport.scale drift (0.99999 / 1.02)
 *      during drag, then exit book -> reopen book -> drag again (tests persistence across reopen).
 *   6. rotate_mid_turn: rotate viewport 393x812 -> 812x393 -> 393x812 mid-turn.
 *   7. cover_rapid_interrupt: rapid swipes in cover (View Transition) mode.
 *
 * Writes JSON report to motion-out/repro-misalign-<engine>.json.
 *
 * Usage:
 *   BASE_URL=http://127.0.0.1:1441 PW_DIR=... PERF_BROWSER=chromium node scripts/motion/repro-misalign.cjs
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
} = require("./lib.cjs");

async function openFreshReader(browser, settings = {}) {
  const context = await createMobileContext(browser);
  const page = await context.newPage();
  await mountTestEpubRoute(page);
  await page.addInitScript(installMotionProbeInit, {
    settings: {
      reading_mode: "paginated",
      page_turn_animation: "slide",
      ...settings,
    },
    clearStartCfi: true,
  });
  await page.goto(`${BASE_URL}/reader/${READING_BOOK}${QUERY}`, { waitUntil: "load" });
  await waitForReaderReady(page, 25000);
  await sleep(400);
  return { context, page };
}

async function runScenario(name, browser, fn, settings) {
  const { context, page } = await openFreshReader(browser, settings);
  try {
    const result = await fn(page);
    return { scenario: name, ...result };
  } catch (err) {
    return { scenario: name, error: String(err && err.stack ? err.stack : err) };
  } finally {
    await context.close();
  }
}

async function main() {
  ensureOutDir();
  const browser = await launchBrowser();
  const scenarios = [];

  try {
    // 1. Single finger swipe triggering both PointerEvents (useReaderInteractions) and TouchEvents (paginator)
    scenarios.push(
      await runScenario("pointer_touch_conflict", browser, async (page) => {
        const before = await inspectAlignment(page);
        await dispatchChapterSwipe(page, {
          startX: 320,
          endX: 110,
          steps: 14,
          durationMs: 220,
          sendPointer: true,
          sendTouch: true,
        });
        await sleep(600);
        const after = await inspectAlignment(page);
        const pageDelta =
          typeof before.page === "number" && typeof after.page === "number"
            ? after.page - before.page
            : null;
        return {
          beforePage: before.page,
          afterPage: after.page,
          pageDelta,
          doubleTurnBug: typeof pageDelta === "number" && pageDelta > 1,
          misaligned: after.misaligned,
          after,
        };
      }),
    );

    // 2. Rapid back-to-back swipes faster than 260ms animation
    scenarios.push(
      await runScenario("rapid_turns", browser, async (page) => {
        const before = await inspectAlignment(page);
        for (let i = 0; i < 6; i += 1) {
          await dispatchChapterSwipe(page, {
            startX: 310,
            endX: 150,
            steps: 5,
            durationMs: 60,
          });
          await sleep(70);
        }
        await sleep(700);
        const after = await inspectAlignment(page);
        return {
          beforePage: before.page,
          afterPage: after.page,
          misaligned: after.misaligned,
          after,
        };
      }),
    );

    // 3. Drag interrupted by touchcancel (no touchend)
    scenarios.push(
      await runScenario("drag_touchcancel", browser, async (page) => {
        const before = await inspectAlignment(page);
        await dispatchChapterSwipe(page, {
          startX: 300,
          endX: 205,
          steps: 8,
          durationMs: 120,
          cancelInsteadOfEnd: true,
          sendPointer: false, // isolate paginator touchcancel handling
          sendTouch: true,
        });
        await sleep(500);
        const after = await inspectAlignment(page);
        return {
          beforePage: before.page,
          afterPage: after.page,
          misaligned: after.misaligned,
          modResidualPx: after.modResidualPx,
          after,
        };
      }),
    );

    // 4. Interrupt mid-turn (at ~90ms) with a quick tap or second drag
    scenarios.push(
      await runScenario("mid_turn_interrupt_tap", browser, async (page) => {
        const before = await inspectAlignment(page);
        // Start a programmatic next() turn (260ms transform anim)
        await page.evaluate(() => {
          const v = document.querySelector("foliate-view");
          void v?.next?.();
        });
        await sleep(90);
        // Tap on page mid-animation (dispatches touchstart + touchend with zero move)
        await dispatchChapterSwipe(page, {
          startX: 200,
          endX: 200,
          steps: 1,
          durationMs: 16,
          sendPointer: false,
          sendTouch: true,
        });
        await sleep(500);
        const after = await inspectAlignment(page);
        return {
          beforePage: before.page,
          afterPage: after.page,
          revertedToOldPage: after.page === before.page,
          misaligned: after.misaligned,
          after,
        };
      }),
    );

    // 5. visualViewport.scale float drift (< 1, e.g. 0.99999) -> drag -> exit book -> reopen book -> drag
    scenarios.push(
      await runScenario("viewport_scale_drift_and_reopen", browser, async (page) => {
        // Navigate via shelf first so history has "/" underneath for clean book-close & reopen
        await page.goto(`${BASE_URL}/${QUERY}`, { waitUntil: "load" });
        await waitForHomeShelf(page);
        await sleep(400);
        await page.click(`[data-book-cover="${READING_BOOK}"]`);
        await waitForReaderReady(page, 25000);
        await sleep(400);

        // Simulate WKWebView float visualViewport.scale drift (0.99999: not > 1 so touchmove drags,
        // yet !== 1 so paginator's `scale === 1` skips snap() on touchend!).
        await page.evaluate(() => {
          const vv = window.visualViewport;
          if (!vv) return;
          try {
            Object.defineProperty(vv, "scale", {
              configurable: true,
              get: () => 0.99999,
            });
          } catch {
            // fallback if non-configurable in engine
          }
        });

        await dispatchChapterSwipe(page, {
          startX: 310,
          endX: 210,
          steps: 8,
          durationMs: 140,
          sendPointer: false,
          sendTouch: true,
        });
        await sleep(500);
        const afterFirstDrag = await inspectAlignment(page);

        // Exit book back to Home, then reopen book WITHOUT reloading the webview/process
        await triggerBookClose(page);
        await waitForHomeShelf(page, 15000);
        await sleep(600);
        await page.click(`[data-book-cover="${READING_BOOK}"]`);
        await waitForReaderReady(page, 25000);
        await sleep(400);

        const afterReopenBeforeDrag = await inspectAlignment(page);
        await dispatchChapterSwipe(page, {
          startX: 310,
          endX: 210,
          steps: 8,
          durationMs: 140,
          sendPointer: false,
          sendTouch: true,
        });
        await sleep(500);
        const afterReopenDrag = await inspectAlignment(page);

        return {
          afterFirstDragMisaligned: afterFirstDrag.misaligned,
          afterFirstDragResidualPx: afterFirstDrag.modResidualPx,
          afterReopenBeforeDragMisaligned: afterReopenBeforeDrag.misaligned,
          afterReopenDragMisaligned: afterReopenDrag.misaligned,
          afterReopenDragResidualPx: afterReopenDrag.modResidualPx,
          persistedAcrossReopen: afterFirstDrag.misaligned && afterReopenDrag.misaligned,
          afterFirstDrag,
          afterReopenDrag,
        };
      }),
    );

    // 6. Rotate viewport mid-turn (393x812 -> 812x393 -> 393x812)
    scenarios.push(
      await runScenario("rotate_mid_turn", browser, async (page) => {
        await dispatchChapterSwipe(page, {
          startX: 310,
          endX: 140,
          steps: 6,
          durationMs: 90,
        });
        await sleep(80);
        await page.setViewportSize({ width: 812, height: 393 });
        await sleep(120);
        await page.setViewportSize({ width: 393, height: 812 });
        await sleep(600);
        const after = await inspectAlignment(page);
        return {
          misaligned: after.misaligned,
          modResidualPx: after.modResidualPx,
          after,
        };
      }),
    );

    // 7. Rapid turns in cover (View Transition) mode
    scenarios.push(
      await runScenario(
        "cover_rapid_interrupt",
        browser,
        async (page) => {
          const before = await inspectAlignment(page);
          for (let i = 0; i < 4; i += 1) {
            await dispatchChapterSwipe(page, {
              startX: 310,
              endX: 130,
              steps: 6,
              durationMs: 80,
            });
            await sleep(90);
          }
          await sleep(800);
          const after = await inspectAlignment(page);
          return {
            beforePage: before.page,
            afterPage: after.page,
            misaligned: after.misaligned,
            after,
          };
        },
        { page_turn_animation: "cover" },
      ),
    );

    const report = {
      engine: ENGINE,
      baseUrl: BASE_URL,
      recordedAt: new Date().toISOString(),
      reproducedCount: scenarios.filter(
        (s) => s.misaligned || s.doubleTurnBug || s.revertedToOldPage || s.persistedAcrossReopen,
      ).length,
      scenarios,
    };

    const outPath = path.join(ensureOutDir(), `repro-misalign-${ENGINE}.json`);
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
    console.log(`Wrote ${outPath}`);
    for (const s of scenarios) {
      console.log(
        `  [${s.scenario}] misaligned=${Boolean(s.misaligned)} residual=${s.modResidualPx ?? s.after?.modResidualPx ?? "?"} doubleTurn=${Boolean(s.doubleTurnBug)} reverted=${Boolean(s.revertedToOldPage)} persisted=${Boolean(s.persistedAcrossReopen)}`,
      );
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
