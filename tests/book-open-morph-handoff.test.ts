import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  cancelBookOpenMorph,
  isBookOpenMorphActive,
  notifyBookOpenReady,
  readBookOpenBackground,
  rememberReaderPaperBackground,
  resetReaderPaperBackgroundForTests,
  runBookOpenMorph,
  syncBookOpenBackground,
} from "../src/utils/book-open-morph.ts";
import { detectBlockingWebOverlay } from "../src/services/native-ios-chrome/route-chrome.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

interface FakeAnimation {
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  finished: Promise<void>;
  resolve: () => void;
  cancelled: boolean;
  cancel: () => void;
}

interface FakeElement {
  tagName: string;
  className: string;
  dataset: Record<string, string>;
  style: Record<string, string>;
  attrs: Record<string, string>;
  children: FakeElement[];
  parent: FakeElement | null;
  connected: boolean;
  animations: FakeAnimation[];
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  appendChild(child: FakeElement): FakeElement;
  remove(): void;
  querySelector(selector: string): FakeElement | null;
  querySelectorAll(selector: string): FakeElement[];
  getBoundingClientRect(): DOMRect;
  animate(keyframes: Keyframe[], options?: KeyframeAnimationOptions): FakeAnimation;
}

function createFakeDom(options: { bodyBg?: string; sourceRect?: DOMRect } = {}) {
  const allAnimations: Array<{ target: FakeElement; anim: FakeAnimation }> = [];
  const createdOverlays: FakeElement[] = [];

  function makeElement(tagName: string): FakeElement {
    const el: FakeElement = {
      tagName: tagName.toUpperCase(),
      className: "",
      dataset: {},
      style: {},
      attrs: {},
      children: [],
      parent: null,
      connected: false,
      animations: [],
      setAttribute(name, value) {
        this.attrs[name] = value;
      },
      getAttribute(name) {
        if (name === "data-book-open-morph") return this.dataset.bookOpenMorph ?? this.attrs[name] ?? null;
        return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
      },
      hasAttribute(name) {
        return this.getAttribute(name) !== null;
      },
      appendChild(child) {
        child.parent = this;
        child.connected = this.connected || this.tagName === "BODY";
        this.children.push(child);
        if (this.tagName === "BODY" && child.dataset.bookOpenMorph === "active") {
          createdOverlays.push(child);
        }
        return child;
      },
      remove() {
        if (this.parent) {
          this.parent.children = this.parent.children.filter((c) => c !== this);
          this.parent = null;
        }
        this.connected = false;
      },
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      getBoundingClientRect() {
        return options.sourceRect ?? ({
          left: 24,
          top: 420,
          width: 110,
          height: 150,
          right: 134,
          bottom: 570,
          x: 24,
          y: 420,
          toJSON() {
            return {};
          },
        } as DOMRect);
      },
      animate(keyframes, animOptions = {}) {
        let resolve!: () => void;
        const finished = new Promise<void>((res) => {
          resolve = res;
        });
        const anim: FakeAnimation = {
          keyframes,
          options: animOptions,
          finished,
          resolve,
          cancelled: false,
          cancel() {
            this.cancelled = true;
            resolve();
          },
        };
        this.animations.push(anim);
        allAnimations.push({ target: this, anim });
        return anim;
      },
    };
    return el;
  }

  const body = makeElement("body");
  body.connected = true;
  const documentElement = makeElement("html");
  documentElement.connected = true;

  const sourceCover = makeElement("div");
  sourceCover.dataset.bookCover = "book-1";
  sourceCover.dataset.coverSource = "grid";
  sourceCover.connected = true;

  const fakeDocument = {
    body,
    documentElement,
    createElement: (tag: string) => makeElement(tag),
    querySelector: (selector: string) => {
      if (selector === "[data-reader-shell]" || selector === "[data-reader-transition-target]") return null;
      if (selector === ".phone-drawer-root") return null;
      return null;
    },
    querySelectorAll: (selector: string) => {
      if (selector.includes("data-book-cover")) return [sourceCover];
      return [];
    },
  };

  const storage = new Map<string, string>();
  const fakeLocalStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
  };

  const fakeWindow = {
    innerWidth: 393,
    innerHeight: 852,
    getComputedStyle: () => ({
      backgroundColor: options.bodyBg ?? "rgb(242, 233, 216)",
      borderRadius: "4px 8px 8px 4px",
      getPropertyValue: () => "",
    }),
  };

  const prev = {
    document: (globalThis as { document?: unknown }).document,
    window: (globalThis as { window?: unknown }).window,
    getComputedStyle: (globalThis as { getComputedStyle?: unknown }).getComputedStyle,
    localStorage: (globalThis as { localStorage?: unknown }).localStorage,
    CSS: (globalThis as { CSS?: unknown }).CSS,
  };

  (globalThis as { document?: unknown }).document = fakeDocument;
  (globalThis as { window?: unknown }).window = fakeWindow;
  (globalThis as { getComputedStyle?: unknown }).getComputedStyle = fakeWindow.getComputedStyle;
  (globalThis as { localStorage?: unknown }).localStorage = fakeLocalStorage;
  (globalThis as { CSS?: unknown }).CSS = { escape: (v: string) => v };

  const restore = () => {
    cancelBookOpenMorph();
    resetReaderPaperBackgroundForTests();
    (globalThis as { document?: unknown }).document = prev.document;
    (globalThis as { window?: unknown }).window = prev.window;
    (globalThis as { getComputedStyle?: unknown }).getComputedStyle = prev.getComputedStyle;
    (globalThis as { localStorage?: unknown }).localStorage = prev.localStorage;
    (globalThis as { CSS?: unknown }).CSS = prev.CSS;
  };

  return { body, sourceCover, allAnimations, createdOverlays, storage, restore };
}

const tick = (ms = 10) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("book-open morph single-flight & first-page-ready handoff", () => {
  it("runs exactly one cover flight without washing out pageFace, and holds overlay until notifyBookOpenReady", async () => {
    const dom = createFakeDom({ bodyBg: "rgb(242, 233, 216)" });
    try {
      rememberReaderPaperBackground("#ffffff");
      let routeCalls = 0;
      let finished = false;
      let resolveCommit!: () => void;
      const commitPromise = new Promise<void>((resolve) => {
        resolveCommit = resolve;
      });

      runBookOpenMorph({
        bookId: "book-1",
        readyTimeoutMs: 5000,
        updateRoute: () => {
          routeCalls += 1;
          return commitPromise;
        },
        onFinish: () => {
          finished = true;
        },
      });

      assert.equal(isBookOpenMorphActive(), true);
      assert.equal(dom.createdOverlays.length, 1, "must mount exactly one overlay");
      const overlay = dom.createdOverlays[0];
      const veil = overlay.children[0];
      const card = overlay.children[1];
      const pageFace = card.children.find((child) => child.dataset.bookReturnPage === "true");
      assert.ok(pageFace, "expected pageFace child inside card");

      // Veil uses the cached reader paper colour (#ffffff), not the beige Home body background.
      assert.equal(veil.style.backgroundColor, "#ffffff");
      // Exactly one card fly-in and one veil fade-in; pageFace must NOT animate into a 0.85 ghost wash.
      assert.equal(card.animations.length, 1, "expected exactly one card fly-in animation");
      assert.equal(veil.animations.length, 1, "expected exactly one veil fade-in animation");
      assert.equal(pageFace.animations.length, 0, "pageFace must not wash out cover into a ghost card");
      assert.equal(pageFace.style.opacity, "0");

      // Finish veil -> route swaps behind opaque veil.
      veil.animations[0].resolve();
      await tick();
      assert.equal(routeCalls, 1, "route should swap once veil is opaque");

      // Finish card flight and route commit BEFORE first-page-ready signal.
      card.animations[0].resolve();
      resolveCommit();
      await tick(20);

      // Overlay MUST still be held on screen (no fade started yet) waiting for first-page render signal.
      assert.equal(isBookOpenMorphActive(), true, "overlay must hold until reader signals first page ready");
      assert.equal(overlay.connected, true);
      assert.equal(overlay.animations.length, 0, "fade-out must not start before first-page-ready signal");
      assert.equal(finished, false);

      // Ready signal for an unrelated book must NOT release this flight.
      notifyBookOpenReady("other-book");
      await tick(15);
      assert.equal(isBookOpenMorphActive(), true);
      assert.equal(overlay.animations.length, 0);

      // Per-book paper sync updates the veil before handoff.
      syncBookOpenBackground("book-1", "#F2E9D8");
      assert.equal(veil.style.backgroundColor, "#F2E9D8");

      // Real first-page-ready signal triggers the single fade-out handoff.
      notifyBookOpenReady("book-1", { backgroundColor: "#ffffff" });
      await tick(15);
      assert.equal(veil.style.backgroundColor, "#ffffff");
      assert.equal(overlay.animations.length, 1, "expected single smooth overlay fade-out after ready signal");
      assert.deepEqual(overlay.animations[0].keyframes, [{ opacity: 1 }, { opacity: 0 }]);

      overlay.animations[0].resolve();
      await tick(15);
      assert.equal(isBookOpenMorphActive(), false);
      assert.equal(overlay.connected, false);
      assert.equal(finished, true);
    } finally {
      dom.restore();
    }
  });

  it("falls back cleanly after readyTimeoutMs if the reader never signals ready", async () => {
    const dom = createFakeDom();
    try {
      let finished = false;
      runBookOpenMorph({
        bookId: "book-slow",
        readyTimeoutMs: 40,
        updateRoute: () => Promise.resolve(),
        onFinish: () => {
          finished = true;
        },
      });

      const overlay = dom.createdOverlays[0];
      const veil = overlay.children[0];
      const card = overlay.children[1];
      veil.animations[0].resolve();
      card.animations[0].resolve();

      await tick(70);
      assert.equal(overlay.animations.length, 1, "fade-out should begin once readyTimeoutMs expires");
      overlay.animations[0].resolve();
      await tick(15);
      assert.equal(isBookOpenMorphActive(), false);
      assert.equal(finished, true);
    } finally {
      dom.restore();
    }
  });

  it("persists and reads reader paper colour with fallback when unset", () => {
    const dom = createFakeDom({ bodyBg: "rgb(242, 233, 216)" });
    try {
      resetReaderPaperBackgroundForTests();
      assert.equal(readBookOpenBackground(), "rgb(242, 233, 216)");

      rememberReaderPaperBackground("#ffffff");
      assert.equal(readBookOpenBackground(), "#ffffff");
      assert.equal(dom.storage.get("lantern-reader-paper-bg"), "#ffffff");

      // Ignores transparent values.
      rememberReaderPaperBackground("transparent");
      rememberReaderPaperBackground("rgba(0, 0, 0, 0)");
      assert.equal(readBookOpenBackground(), "#ffffff");
    } finally {
      dom.restore();
    }
  });

  it("suppresses native iOS chrome from frame 0 while data-book-open-morph is active", () => {
    const morphEl = {
      attrs: { "data-book-open-morph": "active", "aria-hidden": "true" } as Record<string, string>,
      hasAttribute(name: string) {
        return Object.prototype.hasOwnProperty.call(this.attrs, name);
      },
      getAttribute(name: string) {
        return this.attrs[name] ?? null;
      },
      classList: { contains: () => false },
      style: {},
      closest: () => null,
      querySelector: () => null,
    };
    const fakeDoc = {
      querySelectorAll: () => [morphEl],
    } as unknown as Document;

    const result = detectBlockingWebOverlay(fakeDoc, 0);
    assert.equal(result.suppressedTop, true);
    assert.equal(result.suppressedBottom, true);
    assert.equal(result.suppressedTabs, true);
    assert.equal(result.reason, "book-open");
  });

  it("wires Reader first-paint signal and duplicate-tap guard in route-history", () => {
    const reader = read("src/pages/Reader.tsx");
    assert.match(reader, /notifyBookOpenReady\(/);
    assert.match(reader, /syncBookOpenBackground\(/);
    const history = read("src/utils/route-history.ts");
    assert.match(history, /toHref === lastHref && isBookOpenMorphActive\(\)/);
    const gate = read("src/components/BookOpenGateProvider.tsx");
    assert.match(gate, /rememberReaderPaperBackground\(/);
  });
});
