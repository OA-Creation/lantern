import assert from "node:assert/strict";
import test from "node:test";

import { backgroundLuminance, isSystemBack, runSystemBack, type SystemBackDeps } from "../src/services/android-shell.ts";

/** Just enough of a document for the back logic: an event target with a body. */
function fakePage({
  claim = false,
  index = 0,
  path = "/",
  shelf = true,
}: { claim?: boolean; index?: number; path?: string; shelf?: boolean }) {
  const doc = new EventTarget() as EventTarget & { body: object; activeElement: unknown; defaultView: null };
  // One target stands in for body and document: nothing here bubbles.
  doc.body = doc;
  doc.activeElement = doc.body;
  doc.defaultView = null;
  const seen: { key: string; systemBack: boolean }[] = [];
  doc.addEventListener("keydown", (event) => {
    seen.push({ key: (event as KeyboardEvent).key, systemBack: isSystemBack() });
    if (claim) event.preventDefault();
  });
  const calls: string[] = [];
  const deps: SystemBackDeps = {
    document: doc as unknown as Document,
    settle: async () => {},
    historyIndex: () => index,
    pathname: () => path,
    goBack: () => calls.push("back"),
    goHome: () => calls.push("home"),
    onShelf: () => shelf,
    showShelf: () => calls.push("shelf"),
  };
  return { deps, seen, calls };
}

test("back is replayed as Esc, flagged as the system's", async () => {
  const page = fakePage({ claim: true, index: 3, path: "/book/1" });
  assert.equal(await runSystemBack(page.deps), true);
  assert.deepEqual(page.seen, [{ key: "Escape", systemBack: true }]);
  assert.equal(isSystemBack(), false, "the flag is down once the press is over");
  assert.deepEqual(page.calls, [], "a layer took the press, so the page stays");
});

test("with nothing to close, back goes to the previous page", async () => {
  const page = fakePage({ index: 2, path: "/book/1" });
  assert.equal(await runSystemBack(page.deps), true);
  assert.deepEqual(page.calls, ["back"]);
});

test("a page opened with no history behind it goes back to the shelf", async () => {
  const page = fakePage({ index: 0, path: "/vocab" });
  assert.equal(await runSystemBack(page.deps), true);
  assert.deepEqual(page.calls, ["home"]);
});

test("on another workspace of the library, back shows the shelf", async () => {
  const page = fakePage({ index: 0, path: "/", shelf: false });
  assert.equal(await runSystemBack(page.deps), true);
  assert.deepEqual(page.calls, ["shelf"]);
});

test("on the bare shelf back leaves, even with a closed book behind it in the history", async () => {
  const page = fakePage({ index: 2, path: "/" });
  assert.equal(await runSystemBack(page.deps), false);
  assert.deepEqual(page.calls, []);
});

test("bar icons read the paint under them, not see-through layers", () => {
  assert.ok((backgroundLuminance("rgb(245, 241, 232)") ?? 0) > 0.8, "light paper");
  assert.ok((backgroundLuminance("rgb(21, 19, 17)") ?? 1) < 0.05, "dark paper");
  assert.equal(backgroundLuminance("rgba(253, 251, 247, 0.18)"), null, "glass is skipped");
  assert.equal(backgroundLuminance("rgba(0, 0, 0, 0)"), null, "transparent is skipped");
  assert.ok((backgroundLuminance("rgb(0 0 0 / 90%)") ?? 1) < 0.05, "space-separated syntax");
});

test("back skips inert, aria-hidden, and visibility:hidden dialogs (such as closed PhoneDrawer)", async () => {
  const makeLayer = ({
    name,
    inert = false,
    ariaHidden = false,
    visibility = "visible",
    display = "block",
    claim = false,
  }: {
    name: string;
    inert?: boolean;
    ariaHidden?: boolean;
    visibility?: string;
    display?: string;
    claim?: boolean;
  }) => {
    const el = new EventTarget() as EventTarget & {
      hasAttribute: (k: string) => boolean;
      getAttribute: (k: string) => string | null;
      closest: (sel: string) => null;
      __style: { visibility: string; display: string };
    };
    el.hasAttribute = (k: string) => k === "inert" && inert;
    el.getAttribute = (k: string) => (k === "aria-hidden" && ariaHidden ? "true" : null);
    el.closest = () => null;
    el.__style = { visibility, display };
    el.addEventListener("keydown", (event) => {
      received.push(name);
      if (claim) event.preventDefault();
    });
    return el;
  };

  const received: string[] = [];
  const activeDialog = makeLayer({ name: "active", claim: true });
  const inertDrawer = makeLayer({ name: "inertDrawer", inert: true });
  const hiddenDrawer = makeLayer({ name: "hiddenDrawer", visibility: "hidden" });
  const ariaHiddenDrawer = makeLayer({ name: "ariaHiddenDrawer", ariaHidden: true });

  const doc = new EventTarget() as EventTarget & {
    body: object;
    activeElement: unknown;
    defaultView: { getComputedStyle: (el: { __style?: { visibility: string; display: string } }) => { visibility: string; display: string } };
    querySelectorAll: () => unknown[];
  };
  doc.body = doc;
  doc.activeElement = doc.body;
  doc.defaultView = {
    getComputedStyle: (el) => el.__style ?? { visibility: "visible", display: "block" },
  };
  doc.querySelectorAll = () => [activeDialog, inertDrawer, hiddenDrawer, ariaHiddenDrawer];

  const deps: SystemBackDeps = {
    document: doc as unknown as Document,
    settle: async () => {},
    historyIndex: () => 0,
    pathname: () => "/",
    goBack: () => {},
    goHome: () => {},
    onShelf: () => true,
    showShelf: () => {},
  };

  assert.equal(await runSystemBack(deps), true);
  assert.deepEqual(received, ["active"], "Esc must skip inert/hidden layers and hit the active dialog");

  // When only inert/hidden layers exist, Esc falls back to doc.body and bare shelf leaves.
  received.length = 0;
  doc.querySelectorAll = () => [inertDrawer, hiddenDrawer, ariaHiddenDrawer];
  assert.equal(await runSystemBack(deps), false);
  assert.deepEqual(received, []);
});
