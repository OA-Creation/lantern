// In-page iOS / iPadOS Simulator verification driver for v4.2.0 release checklist.
// Injected only into local/CI debug simulator builds via `e2e-ios-release-verify-inject.mjs`.
// Reports progress and JSON results over `log_webview_warning` (scope `e2e-ios`) so
// `scripts/e2e-ios-release-verify.sh` can capture headless Simulator screenshots without
// ever opening Simulator.app.
(() => {
  if (window.__lanternIosReleaseVerify || !window.__LANTERN_IOS_RELEASE_VERIFY_AUTO) return;
  window.__lanternIosReleaseVerify = true;

  const realSetTimeout = window.setTimeout.bind(window);
  const sleep = (ms) => new Promise((done) => realSetTimeout(done, ms));
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
  const log = (message) => invoke("log_webview_warning", { scope: "e2e-ios", message }).catch(() => {});
  const hold = async (name, ms = 1800) => {
    await log(`STEP ${name}`);
    await sleep(ms);
  };

  const report = { checks: {}, notes: {}, pageErrors: [], failures: [] };
  addEventListener("error", (event) => report.pageErrors.push(String(event.message ?? event.error).slice(0, 300)));
  addEventListener("unhandledrejection", (event) =>
    report.pageErrors.push(`unhandled: ${String(event.reason?.message ?? event.reason).slice(0, 300)}`),
  );

  async function waitFor(checkFn, what, ms = 45_000) {
    const end = Date.now() + ms;
    for (;;) {
      try {
        const value = await checkFn();
        if (value) return value;
      } catch {
        // retry
      }
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await sleep(250);
    }
  }

  const check = (name, ok, detail) => {
    report.checks[name] = { ok: Boolean(ok), detail };
    if (!ok) report.failures.push(name);
  };

  const inspectChrome = () => invoke("plugin:lantern-ios|inspect_native_chrome").catch(() => null);
  const view = () => document.querySelector("foliate-view");
  const frames = () => {
    const out = [];
    for (const v of document.querySelectorAll("foliate-view")) {
      for (const { doc } of v.renderer?.getContents?.() ?? []) if (doc?.body) out.push(doc);
    }
    return out;
  };
  const pageText = () =>
    frames()
      .map((doc) => doc.body.textContent)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();

  const navigate = async (path, state = null) => {
    history.pushState(state ? { usr: state } : {}, "", path);
    dispatchEvent(new PopStateEvent("popstate"));
    await sleep(700);
  };

  const main = async () => {
    try {
      if (window.location.pathname.startsWith("/reader")) return;
      await log("START");
      report.notes.viewport = { width: innerWidth, height: innerHeight, dpr: devicePixelRatio };
      report.notes.userAgent = navigator.userAgent;

      // 1. Wait for app & seeded book on shelf.
      await waitFor(() => window.__TAURI_INTERNALS__ && document.body?.innerText.trim().length > 0, "the app");
      const list = await invoke("list_books", { limit: 20 });
      const pride = list.books.find((book) => /pride/i.test(book.title));
      check("seeded book present", Boolean(pride), list.books.map((b) => b.title));
      await waitFor(() => /pride/i.test(document.body.innerText), "shelf showing book", 30_000);
      await sleep(800);

      // Wait for native chrome metrics to settle.
      const homeInspect = await waitFor(async () => {
        const s = await inspectChrome();
        return s && s.mode === "home" && s.loadedModules?.length >= 6 ? s : null;
      }, "native chrome ready", 15_000);

      const isRegular = homeInspect.sizeClass === "regular";
      const prefix = isRegular ? "ipad" : "iphone";
      report.notes.deviceKind = prefix;
      report.notes.homeInspect = homeInspect;

      const requiredModules = [
        "NativeTabBarModule",
        "NativeMenuModule",
        "NativeNavBarModule",
        "NativeToolbarModule",
        "NativeSearchResultsModule",
        "NativeSettingsNavBarModule",
        "NativeIPadChromeModule",
      ];
      const missingModules = requiredModules.filter((m) => !homeInspect.loadedModules?.includes(m));
      check(
        `${prefix}: all native UIKit chrome modules loaded with Liquid Glass`,
        missingModules.length === 0 && Boolean(homeInspect.liquidGlassActive),
        { loadedModules: homeInspect.loadedModules, missingModules, glassTier: homeInspect.glassTier, liquidGlassActive: homeInspect.liquidGlassActive },
      );

      check(`${prefix}: no horizontal overflow on home shelf`, document.documentElement.scrollWidth <= innerWidth + 1, {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth,
      });

      await hold(`${prefix}-home-shelf`);

      if (!isRegular) {
        // === iPHONE COMPACT CHECKS ===
        const webTabBar = document.querySelector("nav.glass-bar");
        check(
          "iphone: native top navBar and bottom Liquid Glass tabBar active without web fallback",
          Boolean(
            homeInspect.navBar?.visible &&
              homeInspect.tabBar?.visible &&
              homeInspect.tabBar.alpha > 0.95 &&
              homeInspect.metrics?.tabBarClearance > 0 &&
              !webTabBar,
          ),
          {
            navBar: homeInspect.navBar,
            tabBar: homeInspect.tabBar,
            topBarClearance: homeInspect.metrics?.topBarClearance ?? 0,
            tabBarClearance: homeInspect.metrics?.tabBarClearance ?? 0,
            webTabBarPresent: Boolean(webTabBar),
          },
        );

        // Shelf last row scrolls clear of native tab bar.
        const scroller = document.querySelector("main .overflow-auto");
        if (scroller && homeInspect.tabBar) {
          scroller.scrollTop = scroller.scrollHeight;
          await sleep(600);
          const footer = [...scroller.querySelectorAll("button")].pop();
          const barTop =
            homeInspect.tabBar.frame?.y > 0
              ? homeInspect.tabBar.frame.y
              : innerHeight - (homeInspect.metrics?.tabBarClearance ?? 0);
          check(
            "iphone: shelf last row clears native tabBar",
            Boolean(footer && footer.getBoundingClientRect().bottom <= barTop + 2),
            { footerBottom: footer?.getBoundingClientRect().bottom ?? null, barTop },
          );
          scroller.scrollTop = 0;
        }

        // Verify book cover native preview hook exists.
        const coverEl = document.querySelector("[data-book-cover]");
        check("iphone: book cover exposes data-book-cover for native menu preview", Boolean(coverEl), {
          bookId: coverEl?.getAttribute("data-book-cover") ?? null,
        });

        // Native 4-section Search (UISearchTab).
        let searchActivated = false;
        try {
          await invoke("plugin:lantern-ios|activate_search_tab", { initialQuery: "Pride" });
          searchActivated = true;
        } catch (e) {
          report.notes.searchActivateErr = String(e);
        }
        await sleep(1200);
        await hold("iphone-native-search");
        check("iphone: native UISearchTab activates cleanly", searchActivated, { searchActivated });

        // Navigate to Book Details (also verifies auto-exit from search + NativeToolbarModule prominentGlass CTA).
        await navigate(`/book/${pride.id}`);
        const detailsInspect = await waitFor(async () => {
          const s = await inspectChrome();
          return s && s.mode === "details" && s.toolbar?.visible ? s : null;
        }, "book details native toolbar", 12_000).catch(() => inspectChrome());
        report.notes.detailsInspect = detailsInspect;
        await hold("iphone-book-details");
        check(
          "iphone: book details shows native prominentGlass bottom toolbar",
          Boolean(detailsInspect?.mode === "details" && detailsInspect?.toolbar?.visible && detailsInspect?.metrics?.toolbarClearance > 0),
          { mode: detailsInspect?.mode, toolbar: detailsInspect?.toolbar, toolbarClearance: detailsInspect?.metrics?.toolbarClearance },
        );

        // Return to Home and verify Settings push + NativeSettingsNavBarModule.
        await navigate("/");
        await sleep(600);
        const openSettingsAt = (detail) => window.dispatchEvent(new CustomEvent("open-settings", { detail }));
        openSettingsAt("root");
        const settingsRootInspect = await waitFor(async () => {
          const s = await inspectChrome();
          return s && s.mode === "settings" ? s : null;
        }, "settings native chrome", 10_000).catch(() => inspectChrome());
        await sleep(500);
        await hold("iphone-settings-root");
        openSettingsAt("advanced");
        await sleep(600);
        const settingsAdvInspect = await inspectChrome();
        await hold("iphone-settings-advanced");
        check(
          "iphone: settings push activates NativeSettingsNavBarModule",
          Boolean(settingsRootInspect?.mode === "settings" && settingsAdvInspect?.settingsNavBar?.visible),
          { rootMode: settingsRootInspect?.mode, advNavBar: settingsAdvInspect?.settingsNavBar },
        );
        // Back to home.
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await sleep(350);
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await sleep(600);
      } else {
        // === iPAD REGULAR-WIDTH CHECKS ===
        const webTabBar = document.querySelector("nav.glass-bar");
        const webAside = [...document.querySelectorAll("aside")].find((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 20 && r.height > 20 && getComputedStyle(el).visibility !== "hidden";
        });
        check(
          "ipad: regular top floating native tabBar + top-right accessory with zero web NavRail",
          Boolean(
            homeInspect.sizeClass === "regular" &&
              homeInspect.tabBar?.visible &&
              homeInspect.ipadAccessory?.visible &&
              homeInspect.metrics?.ipadTopBarClearance > 0 &&
              !webTabBar &&
              !webAside,
          ),
          {
            sizeClass: homeInspect.sizeClass,
            tabBar: homeInspect.tabBar,
            ipadAccessory: homeInspect.ipadAccessory,
            ipadTopBarClearance: homeInspect.metrics?.ipadTopBarClearance ?? 0,
            webTabBarPresent: Boolean(webTabBar),
            webAsidePresent: Boolean(webAside),
          },
        );

        // Sweep all 5 workspaces on iPad and verify no horizontal overflow and top clearance.
        const workspaceResults = {};
        for (const ws of ["all", "vocab", "notes", "qa", "stats"]) {
          await navigate("/", { openFilter: ws });
          await sleep(700);
          const snap = await inspectChrome();
          const clearance = snap?.metrics?.ipadTopBarClearance ?? 0;
          const mainEl = document.querySelector("main");
          const firstHeading = mainEl
            ? [...mainEl.querySelectorAll("h1, h2, [data-book-cover]")].find((el) => {
                const r = el.getBoundingClientRect();
                return r.width > 10 && r.height > 10 && getComputedStyle(el).visibility !== "hidden";
              })
            : null;
          const firstTop = firstHeading ? Math.round(firstHeading.getBoundingClientRect().top) : null;
          workspaceResults[ws] = {
            overflow: document.documentElement.scrollWidth > innerWidth + 1,
            clearance,
            firstTop,
            accessoryVisible: Boolean(snap?.ipadAccessory?.visible),
          };
          if (ws !== "all") await hold(`ipad-workspace-${ws}`, 1200);
        }
        check(
          "ipad: all 5 workspaces render clear of top native tabBar with zero overflow",
          Object.values(workspaceResults).every((r) => !r.overflow && r.accessoryVisible && (r.firstTop === null || r.firstTop >= r.clearance - 6)),
          workspaceResults,
        );

        // Book Details on iPad.
        await navigate(`/book/${pride.id}`);
        await sleep(800);
        await hold("ipad-book-details", 1200);
      }

      // === READER ZERO-GLASS REDLINE & REAL WKWEBVIEW CHECKS (BOTH iPHONE & iPAD) ===
      await navigate(`/reader/${pride.id}`);
      await waitFor(() => pageText().length > 150, "chapter text in reader", 60_000);
      await sleep(1600);

      // Dismiss one-time tap-zone guide if present.
      const guide = [...document.querySelectorAll('body > [role="button"]')].find((el) =>
        el.className.includes("fixed"),
      );
      if (guide) {
        guide.click();
        await sleep(500);
      }

      // Advance past cover/titlepage if needed.
      for (let i = 0; i < 4; i += 1) {
        await view()?.next?.();
        await sleep(700);
      }

      const readerInspect = await inspectChrome();
      report.notes.readerInspect = readerInspect;
      await hold(`${prefix}-reader-zero-glass`);

      check(
        `${prefix}: reader enforces zero-glass while menu is hidden (all native chrome & reader bars hidden)`,
        Boolean(
          readerInspect?.mode === "reader" &&
            readerInspect?.readerZeroGlassEnforced === true &&
            !readerInspect?.readerChromeVisible &&
            !readerInspect?.readerSheetVisible &&
            !readerInspect?.tabBar?.visible &&
            !readerInspect?.navBar?.visible &&
            !readerInspect?.toolbar?.visible &&
            !readerInspect?.settingsNavBar?.visible &&
            !readerInspect?.ipadAccessory?.visible,
        ),
        readerInspect,
      );

      const vpMeta = document.querySelector('meta[name="viewport"]')?.getAttribute("content") ?? "";
      check(
        `${prefix}: reflowable EPUB locks WKWebView whole-page viewport pinch zoom`,
        vpMeta.includes("maximum-scale=1") && vpMeta.includes("user-scalable=no"),
        { viewportMeta: vpMeta },
      );

      // Real WKWebView synthetic/native click event prototype check (diagnostic for haptics isPrimary).
      const wkClickDiag = (() => {
        const ev = new MouseEvent("click", { bubbles: true, button: 0 });
        return {
          mouseEventIsPrimary: ev.isPrimary,
          hasPointerEvent: typeof PointerEvent === "function",
          pointerEventDefaultIsPrimary: typeof PointerEvent === "function" ? new PointerEvent("click").isPrimary : null,
        };
      })();
      report.notes.wkWebViewClickDiag = wkClickDiag;

      // On iPhone, also run real WKWebView scrim tap-through check (5 rounds on AI bottom sheet).
      if (!isRegular) {
        const labelled = (...labels) =>
          [...document.querySelectorAll("button")].filter((el) => labels.includes(el.getAttribute("aria-label")));
        let wkClosed = 0;
        let wkLeaks = 0;
        for (let r = 0; r < 5; r += 1) {
          labelled("讨论", "Discuss").find((b) => !b.closest("[inert]"))?.click();
          const sheet = await waitFor(
            () => document.querySelector('[data-sheet-detent][role="dialog"]'),
            "WKWebView AI sheet",
            6_000,
          ).catch(() => null);
          await sleep(400);
          if (sheet) {
            const scrim = [...document.querySelectorAll("div")].find(
              (el) => el.className.includes("cursor-pointer") && el.getBoundingClientRect().height >= innerHeight * 0.8,
            );
            if (scrim) {
              const pt = { bubbles: true, cancelable: true, clientX: Math.round(innerWidth / 2), clientY: 140, button: 0 };
              scrim.dispatchEvent(new PointerEvent("pointerdown", { ...pt, pointerId: 1, pointerType: "touch", isPrimary: true }));
              scrim.dispatchEvent(new PointerEvent("pointerup", { ...pt, pointerId: 1, pointerType: "touch", isPrimary: true }));
              scrim.dispatchEvent(new MouseEvent("click", pt));
            }
            await sleep(400);
            if (!document.querySelector('[data-sheet-detent][role="dialog"]')) wkClosed += 1;
            if (document.querySelector('[role="menu"]')) wkLeaks += 1;
          }
        }
        check("iphone: real WKWebView sheet scrim tap closes sheet with 0 word-card tap-through", wkClosed === 5 && wkLeaks === 0, {
          wkClosed,
          wkLeaks,
        });
      }

      await navigate("/");
      await sleep(600);
    } catch (error) {
      report.failures.push(`${error?.message ?? error} | ${String(error?.stack ?? "").slice(0, 300)}`);
      report.notes.page = { path: window.location.pathname, text: document.body?.innerText.slice(0, 300) };
      await hold("failed", 1500);
    }

    check("no uncaught page errors", report.pageErrors.length === 0, report.pageErrors);
    const text = JSON.stringify(report);
    const size = 3500;
    const count = Math.ceil(text.length / size);
    for (let index = 0; index < count; index += 1) {
      await log(`RESULT ${index + 1}/${count} ${text.slice(index * size, (index + 1) * size)}`);
    }
    await log(report.failures.length ? "DONE FAIL" : "DONE PASS");
  };

  if (document.readyState === "complete") realSetTimeout(main, 2500);
  else addEventListener("load", () => realSetTimeout(main, 2500));
})();
