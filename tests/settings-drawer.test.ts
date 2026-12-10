import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";

import {
  DRAWER_DESK_GAP_PX,
  DRAWER_DESK_SCRIM_MAX_OPACITY,
  DRAWER_MAX_TRAVEL_PX,
  DRAWER_OFFSCREEN_MARGIN_PX,
  DRAWER_PEEK_PX,
  DRAWER_SPRING_OMEGA_CLOSE,
  DRAWER_SPRING_OMEGA_OPEN,
  DRAWER_STAGE_RADIUS_PX,
  DRAWER_STAGE_SCALE,
  drawerDeskFrame,
  drawerDeskRightPadding,
  drawerDeskScrimOpacity,
  drawerDeskTransform,
  drawerStageFrame,
  drawerStageTransform,
  drawerTravelWidth,
  isDeepNarrowSettingsLevel,
  stepCriticallyDampedSpring,
} from "../src/components/phone-drawer-motion.ts";

describe("phone-drawer-motion (Scheme 1 geometry)", () => {
  it("computes 312px travel on a 393px phone, leaving 81px peeking (frame 1-A)", () => {
    assert.equal(drawerTravelWidth(393), 393 - DRAWER_PEEK_PX);
    assert.equal(drawerTravelWidth(393), 312);
    assert.equal(drawerDeskRightPadding(393), DRAWER_PEEK_PX + DRAWER_DESK_GAP_PX);
  });

  it("caps travel on wider narrow viewports and shrinks gracefully on very small screens", () => {
    assert.equal(drawerTravelWidth(700), DRAWER_MAX_TRAVEL_PX);
    assert.equal(drawerTravelWidth(300), 300 - DRAWER_PEEK_PX);
    assert.ok(drawerDeskRightPadding(700) >= 700 - DRAWER_MAX_TRAVEL_PX + DRAWER_DESK_GAP_PX);
  });

  it("leaves the Home stage untouched at rest so fixed descendants stay viewport-bound", () => {
    const rest = drawerStageFrame(0, 0, 393, false);
    assert.deepEqual(rest, { active: false, transform: "", borderRadius: "", elevated: false });
  });

  it("pushes, scales and rounds the Home stage proportionally during drag and at rest open", () => {
    const half = drawerStageFrame(0.5, 0, 393, false);
    assert.equal(half.active, true);
    assert.equal(half.elevated, true);
    assert.equal(half.transform, "translate3d(156px, 0, 0) scale(0.96)");
    assert.equal(half.borderRadius, `${DRAWER_STAGE_RADIUS_PX / 2}px`);

    const open = drawerStageFrame(1, 0, 393, false);
    assert.equal(open.transform, `translate3d(312px, 0, 0) scale(${DRAWER_STAGE_SCALE})`);
    assert.equal(open.borderRadius, `${DRAWER_STAGE_RADIUS_PX}px`);
  });

  it("relays the Home card off-screen when a sub-page pushes (1-B) and peeks back on swipe-back (1-C)", () => {
    const pushed = drawerStageFrame(1, 1, 393, false);
    assert.equal(
      pushed.transform,
      `translate3d(${393 + DRAWER_OFFSCREEN_MARGIN_PX}px, 0, 0) scale(${DRAWER_STAGE_SCALE})`,
    );

    const returning = drawerStageFrame(1, 0.5, 393, false);
    // Midway between 312px and 417px -> 364.5px
    assert.equal(returning.transform, `translate3d(364.5px, 0, 0) scale(${DRAWER_STAGE_SCALE})`);
  });

  it("shifts and dims the Settings Desk by 28% / 0.92 when covered by a sub-page", () => {
    assert.deepEqual(drawerDeskFrame(0, 0, false), { visible: false, opacity: 0, transform: "", filter: "" });
    assert.deepEqual(drawerDeskFrame(1, 0, false), { visible: true, opacity: 1, transform: "", filter: "" });
    assert.deepEqual(drawerDeskFrame(1, 1, false), {
      visible: true,
      opacity: 1,
      transform: "translate3d(-28%, 0, 0)",
      filter: "brightness(0.92)",
    });
    assert.deepEqual(drawerDeskFrame(1, 0.5, false), {
      visible: true,
      opacity: 1,
      transform: "translate3d(-14%, 0, 0)",
      filter: "brightness(0.96)",
    });
  });

  it("disables scaling and translation under reduced motion and fades the desk only", () => {
    const stage = drawerStageFrame(1, 0, 393, true);
    assert.deepEqual(stage, { active: true, transform: "", borderRadius: "", elevated: false });

    const deskHalf = drawerDeskFrame(0.6, 0, true);
    assert.deepEqual(deskHalf, { visible: true, opacity: 0.6, transform: "", filter: "" });

    const deskOpen = drawerDeskFrame(1, 1, true);
    assert.deepEqual(deskOpen, { visible: true, opacity: 1, transform: "", filter: "" });
  });

  it("marks only second-layer and deeper sub-pages for the right-hand close-to-home button", () => {
    assert.equal(isDeepNarrowSettingsLevel([]), false);
    assert.equal(isDeepNarrowSettingsLevel(["root"]), false);
    assert.equal(isDeepNarrowSettingsLevel(["root", "list:ai"]), true);
    assert.equal(isDeepNarrowSettingsLevel(["root", "list:ai", "pane:services:models"]), true);
  });

  it("computes compositor-only stage/desk transforms and scrim opacity without filter or borderRadius", () => {
    assert.equal(drawerStageTransform(0, 0, 393, false), "");
    assert.equal(drawerStageTransform(1, 0, 393, true), "");
    assert.equal(drawerStageTransform(1, 0, 393, false), `translate3d(312px, 0, 0) scale(${DRAWER_STAGE_SCALE})`);
    assert.equal(
      drawerStageTransform(1, 1, 393, false),
      `translate3d(${393 + DRAWER_OFFSCREEN_MARGIN_PX}px, 0, 0) scale(${DRAWER_STAGE_SCALE})`,
    );

    assert.equal(drawerDeskTransform(1, 0, false), "");
    assert.equal(drawerDeskTransform(1, 1, false), "translate3d(-28%, 0, 0)");
    assert.equal(drawerDeskTransform(1, 0.5, false), "translate3d(-14%, 0, 0)");
    assert.equal(drawerDeskTransform(1, 1, true), "");

    assert.equal(drawerDeskScrimOpacity(0, false), 0);
    assert.equal(drawerDeskScrimOpacity(1, false), DRAWER_DESK_SCRIM_MAX_OPACITY);
    assert.equal(drawerDeskScrimOpacity(0.5, false), DRAWER_DESK_SCRIM_MAX_OPACITY / 2);
    assert.equal(drawerDeskScrimOpacity(1, true), 0);
  });

  it("runs a critically damped spring that preserves release velocity and converges without oscillation", () => {
    // Zero-velocity open from 0 -> 1 never overshoots or oscillates backward.
    let prev = 0;
    for (let ms = 16; ms <= 500; ms += 16) {
      const step = stepCriticallyDampedSpring(0, 1, 0, ms / 1000, DRAWER_SPRING_OMEGA_OPEN);
      assert.ok(step.fraction >= prev - 1e-6, `monotonic increase violated at ${ms}ms`);
      assert.ok(step.fraction <= 1, `fraction exceeded 1 at ${ms}ms`);
      prev = step.fraction;
    }
    const doneOpen = stepCriticallyDampedSpring(0, 1, 0, 0.6, DRAWER_SPRING_OMEGA_OPEN);
    assert.equal(doneOpen.settled, true);
    assert.equal(doneOpen.fraction, 1);

    // Positive release velocity accelerates opening compared to zero release velocity.
    const slow = stepCriticallyDampedSpring(0.3, 1, 0, 0.05, DRAWER_SPRING_OMEGA_OPEN);
    const flick = stepCriticallyDampedSpring(0.3, 1, 8, 0.05, DRAWER_SPRING_OMEGA_OPEN);
    assert.ok(flick.fraction > slow.fraction + 0.1, "flick velocity must carry the drawer forward faster");

    // Closing from 1 -> 0 with negative flick velocity converges cleanly to 0.
    const closingMid = stepCriticallyDampedSpring(0.7, 0, -6, 0.04, DRAWER_SPRING_OMEGA_CLOSE);
    const closingZeroV = stepCriticallyDampedSpring(0.7, 0, 0, 0.04, DRAWER_SPRING_OMEGA_CLOSE);
    assert.ok(closingMid.fraction < closingZeroV.fraction, "closing flick velocity must accelerate closing");
    const doneClose = stepCriticallyDampedSpring(1, 0, 0, 0.5, DRAWER_SPRING_OMEGA_CLOSE);
    assert.equal(doneClose.settled, true);
    assert.equal(doneClose.fraction, 0);
  });
});

describe("settings-open drawer routing", () => {
  it("routes bare openSettings() to the mounted phone drawer while deep links still dispatch events", async () => {
    const result = await build({
      entryPoints: ["src/components/settings-open.ts"],
      bundle: true,
      write: false,
      format: "cjs",
      platform: "node",
      plugins: [
        {
          name: "stub-webview",
          setup(builder) {
            builder.onResolve({ filter: /^@tauri-apps\/api\/webview$/ }, () => ({
              path: "webview",
              namespace: "stub",
            }));
            builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
              contents: "export const getCurrentWebview = () => ({ listen: async () => () => {} });",
            }));
          },
        },
      ],
    });

    const dispatched: unknown[] = [];
    const listeners = new Map<string, ((event: { detail: unknown }) => void)[]>();
    class FakeCustomEvent {
      readonly type: string;
      readonly detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    }
    const fakeWindow = {
      dispatchEvent(event: FakeCustomEvent) {
        dispatched.push(event.detail);
        for (const fn of listeners.get(event.type) ?? []) fn(event);
      },
      addEventListener(type: string, fn: (event: { detail: unknown }) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      removeEventListener(type: string, fn: (event: { detail: unknown }) => void) {
        const list = listeners.get(type) ?? [];
        listeners.set(type, list.filter((item) => item !== fn));
      },
    };

    const mod = { exports: {} as typeof import("../src/components/settings-open.ts") };
    runInNewContext(result.outputFiles[0].text, {
      module: mod,
      exports: mod.exports,
      window: fakeWindow,
      CustomEvent: FakeCustomEvent,
    });

    const api = mod.exports;
    let drawerOpens = 0;
    const unregister = api.registerSettingsDrawer({
      open: () => { drawerOpens += 1; },
      closeImmediate: () => {},
      setRelay: () => {},
      notifySubPageClosed: () => {},
    });

    // Bare openSettings() (Home avatar button) opens the drawer, not the modal event.
    api.openSettings();
    assert.equal(drawerOpens, 1);
    assert.equal(dispatched.length, 0);

    // Deep links still dispatch directly to SettingsHost.
    const received: { destination: unknown; meta: unknown }[] = [];
    const stop = api.listenForOpenSettings((destination, meta) => {
      received.push({ destination, meta });
    });

    api.openSettings("library");
    api.openSettings({ section: "reading", view: "passiveVocab" });
    api.openSettingsFromDrawer({ listHome: "ai" });
    api.openSettingsFromDrawer({ destination: "general", focusDisplayName: true });

    assert.equal(drawerOpens, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(received)), [
      { destination: "library", meta: {} },
      { destination: { section: "reading", view: "passiveVocab" }, meta: {} },
      { destination: "root", meta: { listHome: "ai", fromDrawer: true, focusDisplayName: false } },
      { destination: "general", meta: { fromDrawer: true, focusDisplayName: true } },
    ]);

    // After unmounting Home (e.g. entering Reader or on Desktop), bare openSettings() dispatches normally.
    unregister();
    api.openSettings();
    assert.equal(drawerOpens, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(received[received.length - 1])), { destination: "root", meta: {} });
    stop();
  });
});
