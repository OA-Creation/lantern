import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

Object.assign(globalThis, {
  NodeFilter: {
    SHOW_ELEMENT: 1,
    SHOW_TEXT: 4,
    SHOW_CDATA_SECTION: 8,
    FILTER_ACCEPT: 1,
    FILTER_REJECT: 2,
    FILTER_SKIP: 3,
  },
  HTMLElement: globalThis.HTMLElement ?? class {},
  customElements: globalThis.customElements ?? { define() {} },
});

const paginatorMod = await import("../public/foliate-js/paginator.js") as {
  hasContainerWrapResized: (
    prev: { width: number; height: number } | null | undefined,
    next: { width: number; height: number } | null | undefined,
    epsilon?: number,
  ) => boolean;
};

test("hasContainerWrapResized filters no-op initial ResizeObserver callbacks while preserving real resizes", () => {
  assert.equal(paginatorMod.hasContainerWrapResized(null, { width: 374.4, height: 712 }), true);
  assert.equal(
    paginatorMod.hasContainerWrapResized({ width: 374.4, height: 712 }, { width: 374.4, height: 712 }),
    false,
  );
  assert.equal(
    paginatorMod.hasContainerWrapResized({ width: 374.4, height: 712 }, { width: 374.405, height: 712.004 }),
    false,
  );
  assert.equal(
    paginatorMod.hasContainerWrapResized({ width: 374.4, height: 712 }, { width: 373.4, height: 712 }),
    true,
  );
  assert.equal(
    paginatorMod.hasContainerWrapResized({ width: 374.4, height: 712 }, { width: 374.4, height: 700 }),
    true,
  );
  // Becoming visible after rendering at 0x0 must still trigger a render.
  assert.equal(
    paginatorMod.hasContainerWrapResized({ width: 0, height: 0 }, { width: 374.4, height: 712 }),
    true,
  );
  assert.equal(
    paginatorMod.hasContainerWrapResized({ width: 374.4, height: 712 }, { width: Number.NaN, height: 712 }),
    false,
  );
});

test("Paginator#render flushes pending deferred afterScroll before re-rendering and #beforeRender clears stale resize timers", () => {
  const src = readFileSync(path.join(REPO_ROOT, "public/foliate-js/paginator.js"), "utf8");

  const renderMatch = src.match(/render\(\)\s*\{[\s\S]*?\n\s{4}\}/);
  assert.ok(renderMatch, "expected Paginator#render()");
  const renderBody = renderMatch[0];
  const flushIdx = renderBody.indexOf("this.#flushPendingAfterScroll()");
  const beforeRenderIdx = renderBody.indexOf("this.#beforeRender(");
  assert.ok(flushIdx > 0, "render() must flush pending #afterScroll so #anchor reflects the newly landed page");
  assert.ok(
    flushIdx < beforeRenderIdx,
    "render() must call #flushPendingAfterScroll() before #beforeRender()",
  );

  assert.match(
    src,
    /clearTimeout\(this\.#resizeTimeout\)\s*\n\s*this\.#resizeTimeout = 0\s*\n\s*this\.#lastRenderedWrapSize = \{ width: rawWidth, height: rawHeight \}/,
    "#beforeRender() must clear any queued resize timer and record the rendered #containerWrap box",
  );
  assert.match(
    src,
    /!hasContainerWrapResized\(this\.#lastRenderedWrapSize,\s*\{\s*width,\s*height\s*\}\)/,
    "ResizeObserver must skip scheduling render() when #containerWrap matches the already-rendered size",
  );
});
