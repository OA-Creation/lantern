import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";

import {
  shouldDismissSheetOnScrimEvent,
  shouldShowSheetCloseShield,
} from "../src/components/ui/bottom-sheet-drag.ts";
import { EDGE_PAGE_TURN_RATIO } from "../src/pages/reader/tap-zones.ts";

interface VNode {
  type: unknown;
  props: Record<string, unknown>;
}

function findNode(node: unknown, pred: (el: VNode) => boolean): VNode | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findNode(item, pred);
      if (hit) return hit;
    }
    return null;
  }
  const el = node as VNode;
  return pred(el) ? el : el.props?.children ? findNode(el.props.children, pred) : null;
}

const sheetBundle = await build({
  entryPoints: ["src/components/ui/BottomSheet.tsx"],
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react/jsx-runtime"],
});

function createSheetHarness(coarsePointer: boolean, reducedMotion = false) {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const effects: Array<{ deps?: unknown[]; create: () => void | (() => void); cleanup?: void | (() => void) }> = [];
  let sIdx = 0;
  let rIdx = 0;
  let eIdx = 0;
  let clock = 0;
  let nextTimerId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();

  const fakeWindow = {
    innerHeight: 874,
    matchMedia: (q: string) => ({
      matches: q === "(pointer: coarse)" ? coarsePointer : q === "(prefers-reduced-motion: reduce)" ? reducedMotion : false,
      addEventListener() {},
      removeEventListener() {},
    }),
    setTimeout(fn: () => void, ms = 0) {
      const id = nextTimerId++;
      timers.set(id, { at: clock + ms, fn });
      return id;
    },
    clearTimeout: (id: number) => { timers.delete(id); },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
  };

  const useEffect = (create: () => void | (() => void), deps?: unknown[]) => {
    const i = eIdx++;
    const prev = effects[i];
    if (!prev || !deps || !prev.deps || deps.some((d, k) => !Object.is(d, prev.deps![k]))) {
      effects[i] = { deps, create, cleanup: prev?.cleanup };
    }
  };
  const fakeReact = {
    createContext: (defaultValue: unknown) => ({ defaultValue }),
    useContext: (ctx: { defaultValue: unknown }) => ctx.defaultValue,
    useId: () => "sheet-id",
    useRef: (init: unknown) => (refs[rIdx++] ??= { current: init }),
    useState: (init: unknown) => {
      const i = sIdx++;
      if (!(i in states)) states[i] = typeof init === "function" ? (init as () => unknown)() : init;
      return [states[i], (n: unknown) => { states[i] = typeof n === "function" ? (n as (p: unknown) => unknown)(states[i]) : n; }];
    },
    useEffect,
    useLayoutEffect: useEffect,
    useSyncExternalStore: (_sub: unknown, getSnapshot: () => unknown) => getSnapshot(),
  };
  const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props });
  const mod = { exports: {} as { default: (props: Record<string, unknown>) => unknown } };
  runInNewContext(sheetBundle.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: (id: string) => {
      if (id === "react") return fakeReact;
      if (id === "react-dom") return { createPortal: (n: unknown) => n, flushSync: (fn: () => void) => fn() };
      if (id === "react/jsx-runtime") return { Fragment: Symbol("Fragment"), jsx, jsxs: jsx };
      throw new Error(`unexpected require: ${id}`);
    },
    window: fakeWindow,
    document: { body: {}, activeElement: null, querySelectorAll: () => [] },
    requestAnimationFrame: fakeWindow.requestAnimationFrame,
    cancelAnimationFrame: fakeWindow.cancelAnimationFrame,
  });

  const BottomSheet = mod.exports.default;
  let lastProps: Record<string, unknown> = {};
  let lastTree: unknown = null;
  const runPass = (props: Record<string, unknown>) => {
    sIdx = 0; rIdx = 0; eIdx = 0;
    return BottomSheet(props);
  };
  const render = (props: Record<string, unknown>) => {
    lastProps = props;
    const prev = effects.map((e) => e?.create);
    lastTree = runPass(props);
    for (let i = 0; i < effects.length; i += 1) {
      if (effects[i] && effects[i].create !== prev[i]) {
        if (typeof effects[i].cleanup === "function") effects[i].cleanup!();
        effects[i].cleanup = effects[i].create();
      }
    }
    lastTree = runPass(props);
    return lastTree;
  };
  const advance = (ms: number) => {
    clock += ms;
    for (const [id, entry] of [...timers.entries()]) {
      if (entry.at <= clock) { timers.delete(id); entry.fn(); }
    }
    return render(lastProps);
  };
  return { render, rerender: () => render(lastProps), advance, tree: () => lastTree };
}

function makeEvent(sameTarget = true) {
  let stopped = false;
  let prevented = false;
  const target = {};
  return {
    target,
    currentTarget: sameTarget ? target : {},
    stopPropagation() { stopped = true; },
    preventDefault() { prevented = true; },
    get stopped() { return stopped; },
    get prevented() { return prevented; },
  };
}

test("pure scrim dismiss & close shield policy isolates coarse pointers without altering desktop", () => {
  assert.equal(shouldDismissSheetOnScrimEvent({ phase: "pointerdown", coarsePointer: false, open: true, onScrim: true, startedInsideSheet: false }), true);
  assert.equal(shouldDismissSheetOnScrimEvent({ phase: "click", coarsePointer: false, open: true, onScrim: true, startedInsideSheet: false }), false);
  assert.equal(shouldShowSheetCloseShield({ coarsePointer: false, closing: true, shieldHolding: true }), false);

  assert.equal(shouldDismissSheetOnScrimEvent({ phase: "pointerdown", coarsePointer: true, open: true, onScrim: true, startedInsideSheet: false }), false);
  assert.equal(shouldDismissSheetOnScrimEvent({ phase: "click", coarsePointer: true, open: true, onScrim: true, startedInsideSheet: false }), true);
  assert.equal(shouldDismissSheetOnScrimEvent({ phase: "click", coarsePointer: true, open: true, onScrim: true, startedInsideSheet: true }), false);
  assert.equal(shouldShowSheetCloseShield({ coarsePointer: true, closing: true, shieldHolding: false }), true);
  assert.equal(shouldShowSheetCloseShield({ coarsePointer: true, closing: false, shieldHolding: true }), true);
  assert.equal(shouldShowSheetCloseShield({ coarsePointer: true, closing: false, shieldHolding: false }), false);
});

test("BottomSheet on coarse pointer consumes the closing tap and shields taps through the exit animation", () => {
  const h = createSheetHarness(true);
  let open = true;
  let closeCalls = 0;
  const props = () => ({
    open,
    onClose: () => { closeCalls += 1; open = false; },
    detents: true, inline: true, keepMounted: true, manageFocus: false, children: null,
  });

  h.render(props());
  const scrim = findNode(h.tree(), (el) => el.type === "div" && typeof el.props.onClick === "function");
  assert.ok(scrim && /\bcursor-pointer\b/.test(String(scrim.props.className)));
  assert.equal(findNode(h.tree(), (el) => "data-sheet-close-shield" in el.props), null);

  // pointerdown must not close yet, so the trailing click still lands on the scrim.
  (scrim.props.onPointerDown as (ev: unknown) => void)(makeEvent(true));
  assert.equal(closeCalls, 0);

  // click consumes the tap and starts closing; close shield mounts immediately.
  const clickEv = makeEvent(true);
  (scrim.props.onClick as (ev: unknown) => void)(clickEv);
  assert.equal(clickEv.stopped && clickEv.prevented, true);
  assert.equal(closeCalls, 1);

  h.render(props());
  const shield = findNode(h.tree(), (el) => "data-sheet-close-shield" in el.props);
  assert.ok(shield, "expected coarse-pointer close shield during exit animation");

  // A tap starting mid-exit (t=100ms) keeps the shield up past sheetExitMs (140ms) until its click lands.
  h.advance(100);
  const midDown = makeEvent(true);
  (shield.props.onPointerDown as (ev: unknown) => void)(midDown);
  assert.equal(midDown.stopped && midDown.prevented, true);
  h.rerender();

  h.advance(100);
  const held = findNode(h.tree(), (el) => "data-sheet-close-shield" in el.props);
  assert.ok(held, "shield must stay up until the in-flight tap finishes its click");
  const midUp = makeEvent(true);
  const midClick = makeEvent(true);
  (held.props.onPointerUp as (ev: unknown) => void)(midUp);
  (held.props.onClick as (ev: unknown) => void)(midClick);
  assert.equal(midUp.stopped && midUp.prevented && midClick.stopped && midClick.prevented, true);
  h.rerender();
  assert.equal(findNode(h.tree(), (el) => "data-sheet-close-shield" in el.props), null);
});

test("BottomSheet on coarse pointer ignores drags starting inside the sheet and handles reduced motion safely", () => {
  const h1 = createSheetHarness(true);
  let closes = 0;
  h1.render({ open: true, onClose: () => { closes += 1; }, inline: true, manageFocus: false, children: null });
  const scrim = findNode(h1.tree(), (el) => el.type === "div" && typeof el.props.onClick === "function");
  const dialog = findNode(h1.tree(), (el) => el.props.role === "dialog");
  assert.ok(scrim && dialog);
  (dialog.props.onPointerDown as (ev: unknown) => void)(makeEvent(true));
  (scrim.props.onClick as (ev: unknown) => void)(makeEvent(true));
  assert.equal(closes, 0);

  const h2 = createSheetHarness(true, true);
  let open = true;
  let reducedCloses = 0;
  const props = () => ({ open, onClose: () => { reducedCloses += 1; open = false; }, inline: true, keepMounted: false, manageFocus: false, children: null });
  h2.render(props());
  const rScrim = findNode(h2.tree(), (el) => el.type === "div" && typeof el.props.onClick === "function");
  assert.ok(rScrim);
  (rScrim.props.onPointerDown as (ev: unknown) => void)(makeEvent(true));
  assert.equal(reducedCloses, 0);
  const rClick = makeEvent(true);
  (rScrim.props.onClick as (ev: unknown) => void)(rClick);
  assert.equal(rClick.stopped && rClick.prevented, true);
  assert.equal(reducedCloses, 1);
  h2.render(props());
  assert.equal(h2.tree(), null);
});

test("BottomSheet on fine pointer (desktop) keeps immediate pointerdown dismiss and non-blocking exit", () => {
  const h = createSheetHarness(false);
  let open = true;
  let closeCalls = 0;
  const props = () => ({ open, onClose: () => { closeCalls += 1; open = false; }, inline: true, manageFocus: false, children: null });
  h.render(props());
  const scrim = findNode(h.tree(), (el) => el.type === "div" && typeof el.props.onPointerDown === "function" && el.props.role === undefined);
  assert.ok(scrim);
  (scrim.props.onPointerDown as (ev: unknown) => void)(makeEvent(true));
  assert.equal(closeCalls, 1);
  h.render(props());
  const closingScrim = findNode(h.tree(), (el) => el.type === "div" && el.props.inert === true);
  assert.ok(closingScrim && /\bpointer-events-none\b/.test(String(closingScrim.props.className)));
  assert.equal(findNode(h.tree(), (el) => "data-sheet-close-shield" in el.props), null);
});

test("iOS simulator smoke driver picks words inside the middle band clear of edge page-turn strips", () => {
  const driver = readFileSync("scripts/e2e-ios-smoke-driver.js", "utf8");
  const minMatch = driver.match(/boxWidth \* (0\.\d+)/);
  const maxMatch = driver.match(/maxHostX = boxLeft \+ boxWidth \* (0\.\d+)/);
  assert.ok(minMatch && maxMatch);
  assert.ok(Number(minMatch[1]) > EDGE_PAGE_TURN_RATIO);
  assert.ok(Number(maxMatch[1]) < 1 - EDGE_PAGE_TURN_RATIO);
  assert.match(driver, /check\("tapping a word opens its card"/);
  assert.match(driver, /check\("the card fits the screen"/);
});
