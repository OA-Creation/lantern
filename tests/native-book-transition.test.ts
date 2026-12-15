import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  cancelNativeBookClose,
  cancelNativeBookOpen,
  isNativeBookCloseActive,
  isNativeBookOpenActive,
  isNativeBookTransitionAvailable,
  notifyNativeBookOpenReady,
  parseCornerRadiusPx,
  resetNativeBookTransitionForTests,
  runNativeBookClose,
  runNativeBookOpen,
  syncNativeBookOpenPaperColor,
  type BookTransitionWindow,
  type NativeBookTransitionMessage,
} from "../src/services/native-ios-chrome/book-transition.ts";
import {
  cancelBookOpenMorph,
  isBookOpenMorphActive,
  notifyBookOpenReady,
  readBookOpenBackground,
  rememberBookPaperBackground,
  rememberReaderPaperBackground,
  resetReaderPaperBackgroundForTests,
  syncBookOpenBackground,
} from "../src/utils/book-open-morph.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");
const tick = (ms = 15) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function createFakeBridgeWindow() {
  const posted: NativeBookTransitionMessage[] = [];
  const win = {
    webkit: {
      messageHandlers: {
        lanternBookTransition: {
          postMessage(msg: unknown) {
            posted.push(msg as NativeBookTransitionMessage);
          },
        },
      },
    },
  } as unknown as BookTransitionWindow;
  return { win, posted };
}

describe("NativeBookTransitionOverlay JS bridge & state machine", () => {
  it("parses CSS border-radius strings into clamped UIKit point radii", () => {
    assert.equal(parseCornerRadiusPx("4px 8px 8px 4px"), 8);
    assert.equal(parseCornerRadiusPx("12px"), 12);
    assert.equal(parseCornerRadiusPx("40px"), 24);
    assert.equal(parseCornerRadiusPx("0px"), 0);
    assert.equal(parseCornerRadiusPx(""), 8);
    assert.equal(parseCornerRadiusPx(null), 8);
  });

  it("reports unavailable when WebKit bridge is absent (iPad / desktop / Android / browser)", () => {
    assert.equal(isNativeBookTransitionAvailable({} as BookTransitionWindow), false);
    const { win } = createFakeBridgeWindow();
    assert.equal(isNativeBookTransitionAvailable(win), true);
  });

  it("runs open flow: frame-0 freeze -> immediate parallel route mount -> paper color sync -> ready handoff -> clean finish", async () => {
    resetNativeBookTransitionForTests();
    const { win, posted } = createFakeBridgeWindow();
    let routeCalls = 0;
    let isolated = 0;
    let finished = false;

    try {
      const started = runNativeBookOpen({
        bookId: "book-42",
        sourceRect: { x: 24, y: 310, width: 110, height: 165 },
        cornerRadius: 8,
        paperColor: "#FBF8F1",
        coverPath: "/tmp/cover.webp",
        coverSrc: "asset://localhost/tmp/cover.webp",
        title: "Pride and Prejudice",
        author: "Jane Austen",
        reducedMotion: false,
        acquireIsolation: () => {
          isolated += 1;
          return () => {
            isolated -= 1;
          };
        },
        updateRoute: () => {
          routeCalls += 1;
        },
        onFinish: () => {
          finished = true;
        },
        readyTimeoutMs: 5000,
        freezeFallbackMs: 200,
        targetWindow: win,
      });

      assert.equal(started, true);
      assert.equal(isNativeBookOpenActive(), true);
      assert.equal(isBookOpenMorphActive(), true);
      assert.equal(isolated, 1);
      assert.equal(posted.length, 1);
      assert.equal(posted[0].t, "startOpen");
      assert.equal(posted[0].bookId, "book-42");
      assert.equal(posted[0].reducedMotion, false);
      const token = posted[0].token;

      // Stale token freeze is ignored; matching token triggers immediate parallel route mount.
      win.__lanternBookTransition?.onOpenFrozen(token + 99);
      assert.equal(routeCalls, 0);
      win.__lanternBookTransition?.onOpenFrozen(token);
      assert.equal(routeCalls, 1);

      // Per-book paper color update forwards to Swift only for matching bookId.
      syncNativeBookOpenPaperColor("other-book", "#000000");
      assert.equal(posted.length, 1);
      syncBookOpenBackground("book-42", "#F2E9D8");
      assert.equal(posted.length, 2);
      assert.deepEqual(posted[1], { t: "updatePaperColor", token, paperColor: "#F2E9D8" });

      // Ready signal for unrelated book is ignored; matching book sends openReady once.
      notifyBookOpenReady("other-book");
      assert.equal(posted.length, 2);
      notifyBookOpenReady("book-42", { backgroundColor: "#F2E9D8" });
      assert.equal(posted.length, 3);
      assert.deepEqual(posted[2], { t: "openReady", token, paperColor: "#F2E9D8" });

      // Duplicate ready signal does not spam Swift.
      notifyNativeBookOpenReady("book-42", "#F2E9D8");
      assert.equal(posted.length, 3);

      // Swift completion tears down JS state cleanly.
      win.__lanternBookTransition?.onOpenFinished(token);
      assert.equal(isNativeBookOpenActive(), false);
      assert.equal(isBookOpenMorphActive(), false);
      assert.equal(isolated, 0);
      assert.equal(finished, true);
    } finally {
      resetNativeBookTransitionForTests();
      resetReaderPaperBackgroundForTests();
    }
  });

  it("falls back to mounting route after freezeFallbackMs and sends openReady after readyTimeoutMs", async () => {
    resetNativeBookTransitionForTests();
    const { win, posted } = createFakeBridgeWindow();
    let routeCalls = 0;

    try {
      runNativeBookOpen({
        bookId: "book-slow",
        sourceRect: null,
        cornerRadius: 8,
        paperColor: "#ffffff",
        updateRoute: () => {
          routeCalls += 1;
        },
        freezeFallbackMs: 20,
        readyTimeoutMs: 45,
        targetWindow: win,
      });

      await tick(30);
      assert.equal(routeCalls, 1, "route mounts even if onOpenFrozen never returns");

      await tick(35);
      const readyMsg = posted.find((m) => m.t === "openReady");
      assert.ok(readyMsg, "openReady must fire when readyTimeoutMs expires");
    } finally {
      resetNativeBookTransitionForTests();
    }
  });

  it("handles mid-flight open interruption cleanly without dropping navigation or leaking state", () => {
    resetNativeBookTransitionForTests();
    const { win, posted } = createFakeBridgeWindow();
    let routeCalls = 0;
    let isolated = 0;
    let finished = 0;

    try {
      runNativeBookOpen({
        bookId: "book-interrupt",
        sourceRect: { x: 20, y: 120, width: 90, height: 135 },
        cornerRadius: 8,
        paperColor: "#ffffff",
        acquireIsolation: () => {
          isolated += 1;
          return () => {
            isolated -= 1;
          };
        },
        updateRoute: () => {
          routeCalls += 1;
        },
        onFinish: () => {
          finished += 1;
        },
        freezeFallbackMs: 500,
        readyTimeoutMs: 5000,
        targetWindow: win,
      });

      const token = posted[0].t === "startOpen" ? posted[0].token : -1;
      // Interrupt before onOpenFrozen even fires.
      cancelBookOpenMorph();

      assert.equal(routeCalls, 1, "held navigation must still apply before interrupting navigation");
      assert.equal(isNativeBookOpenActive(), false);
      assert.equal(isolated, 0);
      assert.equal(finished, 1);
      assert.deepEqual(posted[1], { t: "cancel", token });

      // Late callbacks from cancelled token are safely ignored.
      win.__lanternBookTransition?.onOpenFrozen(token);
      win.__lanternBookTransition?.onOpenFinished(token);
      assert.equal(routeCalls, 1);
      assert.equal(finished, 1);
    } finally {
      resetNativeBookTransitionForTests();
    }
  });

  it("runs symmetric close flow: freeze -> route commit -> dynamic scrolled rect measurement -> hide/reveal target -> settle", async () => {
    resetNativeBookTransitionForTests();
    const { win, posted } = createFakeBridgeWindow();
    let hidden = false;
    let settledGen: number | null = null;
    let finished = false;

    try {
      const started = runNativeBookClose({
        bookId: "book-42",
        paperColor: "#FBF8F1",
        coverPath: "/tmp/cover.webp",
        title: "Pride and Prejudice",
        reducedMotion: false,
        onBegin: () => 7,
        onSettle: (gen) => {
          settledGen = gen;
        },
        updateRoute: async () => {
          await tick(5);
        },
        resolveTarget: () => ({
          // Simulated shifted rect after shelf scroll
          targetRect: { x: 140, y: 215, width: 108, height: 162 },
          cornerRadius: 8,
          hideTarget: () => {
            hidden = true;
            return () => {
              hidden = false;
            };
          },
        }),
        onFinish: () => {
          finished = true;
        },
        freezeFallbackMs: 200,
        targetWindow: win,
      });

      assert.equal(started, true);
      assert.equal(isNativeBookCloseActive(), true);
      assert.equal(posted[0].t, "startClose");
      const token = posted[0].token;

      win.__lanternBookTransition?.onCloseFrozen(token);
      await tick(25);

      assert.equal(hidden, true, "DOM cover slot is hidden while native card shrinks in");
      assert.equal(posted.length, 2);
      assert.equal(posted[1].t, "commitClose");
      if (posted[1].t === "commitClose") {
        assert.deepEqual(posted[1].targetRect, { x: 140, y: 215, width: 108, height: 162 });
      }

      // Reveal target fires on landing before final cleanup.
      win.__lanternBookTransition?.onCloseRevealTarget(token);
      assert.equal(hidden, false, "DOM cover slot is restored immediately on landing");
      assert.equal(isNativeBookCloseActive(), true);

      win.__lanternBookTransition?.onCloseFinished(token);
      assert.equal(isNativeBookCloseActive(), false);
      assert.equal(settledGen, 7);
      assert.equal(finished, true);
    } finally {
      resetNativeBookTransitionForTests();
    }
  });

  it("handles missing target cover (scrolled off-screen) and mid-close interruption cleanly", async () => {
    resetNativeBookTransitionForTests();
    const { win, posted } = createFakeBridgeWindow();
    let hidden = false;

    try {
      // 1. Off-screen target -> commitClose sends targetRect: null (graceful fade-out).
      runNativeBookClose({
        bookId: "book-offscreen",
        paperColor: "#ffffff",
        updateRoute: async () => {},
        resolveTarget: () => ({ targetRect: null }),
        targetWindow: win,
      });
      const t1 = posted[0].t === "startClose" ? posted[0].token : -1;
      win.__lanternBookTransition?.onCloseFrozen(t1);
      await tick(15);
      assert.equal(posted[1].t, "commitClose");
      if (posted[1].t === "commitClose") {
        assert.equal(posted[1].targetRect, null);
      }
      win.__lanternBookTransition?.onCloseFinished(t1);
      assert.equal(isNativeBookCloseActive(), false);

      // 2. Interruption during close restores hidden target immediately.
      runNativeBookClose({
        bookId: "book-mid-cancel",
        paperColor: "#ffffff",
        updateRoute: async () => {},
        resolveTarget: () => ({
          targetRect: { x: 10, y: 20, width: 100, height: 150 },
          hideTarget: () => {
            hidden = true;
            return () => {
              hidden = false;
            };
          },
        }),
        targetWindow: win,
      });
      const t2 = posted[2].t === "startClose" ? posted[2].token : -1;
      win.__lanternBookTransition?.onCloseFrozen(t2);
      await tick(15);
      assert.equal(hidden, true);

      cancelNativeBookClose();
      assert.equal(hidden, false, "cancelled close must restore hidden DOM cover");
      assert.equal(isNativeBookCloseActive(), false);
      assert.equal(posted.at(-1)?.t, "cancel");
    } finally {
      resetNativeBookTransitionForTests();
    }
  });

  it("forwards reducedMotion flag cleanly for both open and close without hiding target slot", async () => {
    resetNativeBookTransitionForTests();
    const { win, posted } = createFakeBridgeWindow();
    let resolveCalled = false;

    try {
      runNativeBookOpen({
        bookId: "book-rm",
        sourceRect: { x: 10, y: 20, width: 100, height: 150 },
        cornerRadius: 8,
        paperColor: "#ffffff",
        reducedMotion: true,
        updateRoute: () => {},
        targetWindow: win,
      });
      assert.equal(posted[0].t, "startOpen");
      if (posted[0].t === "startOpen") assert.equal(posted[0].reducedMotion, true);
      cancelNativeBookOpen();

      runNativeBookClose({
        bookId: "book-rm",
        paperColor: "#ffffff",
        reducedMotion: true,
        updateRoute: async () => {},
        resolveTarget: () => {
          resolveCalled = true;
          return { targetRect: { x: 10, y: 20, width: 100, height: 150 } };
        },
        targetWindow: win,
      });
      const closeStart = posted.find((m) => m.t === "startClose");
      assert.ok(closeStart && closeStart.t === "startClose");
      assert.equal(closeStart.reducedMotion, true);
      win.__lanternBookTransition?.onCloseFrozen(closeStart.token);
      await tick(15);
      assert.equal(resolveCalled, false, "reducedMotion close fades without hiding a cover slot");
      const commit = posted.find((m) => m.t === "commitClose");
      assert.ok(commit && commit.t === "commitClose");
      assert.equal(commit.targetRect, null);
    } finally {
      resetNativeBookTransitionForTests();
    }
  });

  it("caches per-book paper backgrounds without overwriting the global theme default", () => {
    resetReaderPaperBackgroundForTests();
    try {
      rememberReaderPaperBackground("#ffffff");
      rememberBookPaperBackground("book-sepia", "#F2E9D8");
      rememberBookPaperBackground("book-dark", "#1C1C1E");

      assert.equal(readBookOpenBackground("book-sepia"), "#F2E9D8");
      assert.equal(readBookOpenBackground("book-dark"), "#1C1C1E");
      assert.equal(readBookOpenBackground("book-unseen"), "#ffffff");
      assert.equal(readBookOpenBackground(), "#ffffff");
    } finally {
      resetReaderPaperBackgroundForTests();
    }
  });

  it("wires NativeBookTransitionOverlay in Swift coordinator and keeps zero-glass invariants", () => {
    const coordinator = read("src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeChromeCoordinator.swift");
    assert.match(coordinator, /"NativeBookTransitionOverlay"/);

    const swift = read("src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeBookTransitionOverlay.swift");
    assert.match(swift, /UIDevice\.current\.userInterfaceIdiom == \.phone/);
    assert.match(swift, /resizableSnapshotView\(/);
    assert.match(swift, /UISpringTimingParameters\(dampingRatio: 1\.0\)/);
    assert.match(swift, /UIAccessibility\.isReduceMotionEnabled/);
    assert.match(swift, /hostView\.isUserInteractionEnabled = false/);
    assert.match(swift, /insertSubview\(hostView, aboveSubview: webview\)/);
    assert.match(swift, /isFullyInsideWebview/);
    // Zero glass invariant: never introduce UIGlassEffect or UIVisualEffectView.
    assert.doesNotMatch(swift, /UIGlassEffect|UIVisualEffectView|UIBlurEffect/);

    const banner = read("src/components/onboarding/LibraryHintBanner.tsx");
    assert.match(banner, /cachedHintReason/);
    assert.match(banner, /cachedHintChecked/);

    const history = read("src/utils/route-history.ts");
    assert.match(history, /isNativeBookTransitionAvailable\(\)/);
    assert.match(history, /runNativeBookOpen\(/);
    assert.match(history, /runNativeBookClose\(/);
  });

  it("waits for settled animation frames before measuring close target rect", async () => {
    resetNativeBookTransitionForTests();
    const { win, posted } = createFakeBridgeWindow();
    const rafQueue: Array<() => void> = [];
    (win as unknown as { requestAnimationFrame?: (cb: () => void) => number }).requestAnimationFrame = (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };

    let measuredAtY = 636;
    try {
      runNativeBookClose({
        bookId: "book-settle",
        paperColor: "#EFE9DC",
        updateRoute: async () => {},
        resolveTarget: () => ({
          targetRect: { x: 16, y: measuredAtY, width: 114, height: 152 },
          cornerRadius: 8,
        }),
        targetWindow: win,
      });
      const token = posted[0].t === "startClose" ? posted[0].token : -1;
      win.__lanternBookTransition?.onCloseFrozen(token);
      await tick(10);

      // Before the 2 animation frames settle, commitClose must not have measured stale y=636 yet.
      assert.equal(posted.length, 1);
      assert.equal(rafQueue.length, 1);

      // Simulate post-mount layout settling to final y=688.75 before frame 2.
      measuredAtY = 688.75;
      rafQueue.shift()?.();
      assert.equal(rafQueue.length, 1);
      rafQueue.shift()?.();
      await tick(10);

      assert.equal(posted.length, 2);
      assert.equal(posted[1].t, "commitClose");
      if (posted[1].t === "commitClose") {
        assert.deepEqual(posted[1].targetRect, { x: 16, y: 688.75, width: 114, height: 152 });
      }
    } finally {
      resetNativeBookTransitionForTests();
    }
  });
});
