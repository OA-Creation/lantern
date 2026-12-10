import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { ChevronRight } from "./icons.ts";
import Block from "./ui/Block";
import { pushKeyLayer } from "./layer-stack";
import { focusFirstElement, trapTabKey } from "./focus-trap";
import { avatarInitials } from "../utils/avatar-initials";
import { motionDuration, prefersReducedMotion } from "./motion";
import { LANGUAGE_OPTIONS } from "./settings/languageOptions";
import { isServicesViewAvailable, type ServicesView } from "./settings/services-views";
import {
  availableHomes,
  hasPaneList,
  homeEntry,
  SETTINGS_HOME_GROUPS,
  type SettingsHome,
  type SettingsPane,
} from "./settings/settings-sections";
import { platform } from "../services/platform";
import { getAllSettings } from "../hooks/useSettings";
import { applySettingsChange, listenForSettingsChanged } from "./settings-events";
import {
  openSettingsFromDrawer,
  preloadSettingsModal,
  registerSettingsDrawer,
  type DrawerRelayState,
} from "./settings-open";
import {
  DRAWER_SPRING_OMEGA_CLOSE,
  DRAWER_SPRING_OMEGA_OPEN,
  drawerDeskRightPadding,
  drawerDeskScrimOpacity,
  drawerDeskTransform,
  drawerStageTransform,
  drawerTravelWidth,
  stepCriticallyDampedSpring,
} from "./phone-drawer-motion";
import {
  useDrawerGesture,
  DRAWER_EDGE_ZONE_PX,
  type DrawerGestureState,
  type DrawerPointerInput,
} from "../hooks/useDrawerGesture";

interface PhoneDrawerProps {
  rootRef: RefObject<HTMLDivElement | null>;
  stageRef: RefObject<HTMLDivElement | null>;
  userName: string;
}

interface DeskSummaryState {
  settings: Record<string, string>;
  modelsReady: boolean | null;
  syncOn: boolean | null;
}

const EDGE_ZONE_STYLE = { width: DRAWER_EDGE_ZONE_PX } as const;
const INTERACTIVE_SWIPE_IGNORE = 'input, textarea, select, [contenteditable="true"], [data-no-drawer-swipe]';
const TOUCH_POINTER_SUPPRESS_MS = 400;

function isPaneAvailable(pane: SettingsPane): boolean {
  if (pane.section === "mcp") return platform.hasMcpIntegration;
  if (pane.section === "services" && pane.view) return isServicesViewAvailable(pane.view as ServicesView);
  return true;
}

/**
 * Checks once at gesture start whether `target` sits inside a horizontally
 * scrollable container (such as `ShelfChips`) so full-stage drawer swipes never
 * steal horizontal scrolls. Never called during move frames.
 */
function hasHorizontalScrollAncestor(target: Element, stopAt: Element | null): boolean {
  let node: Element | null = target;
  while (node && node !== stopAt) {
    if (node.scrollWidth > node.clientWidth + 1) {
      const overflowX = window.getComputedStyle(node).overflowX;
      if (overflowX === "auto" || overflowX === "scroll") return true;
    }
    node = node.parentElement;
  }
  return false;
}

/**
 * Scheme 1 「推页桌面 · 满屏接力」 — the phone's push-page settings drawer on Home.
 *
 * Swiping right from the left edge or anywhere on Home (outside horizontal
 * scrollers) — or tapping the Home avatar button — pushes the Home stage right
 * as a rounded 0.92× paper card, revealing the `.settings-scope` Settings Desk
 * underneath. Dragging and velocity-preserving critically damped springs drive
 * compositor-only properties (`transform: translate3d(...) scale(...)` and
 * scrim `opacity`), with zero per-frame `filter`, `border-radius`, or layout
 * writes and zero mid-drag React re-renders.
 *
 * Under `prefers-reduced-motion: reduce`, the Home stage stays still (no scale
 * or translate) and the Settings Desk fades in over `--motion-instant`.
 */
const PhoneDrawer = memo(function PhoneDrawer({ rootRef, stageRef, userName }: PhoneDrawerProps) {
  const { t, i18n } = useTranslation();
  const deskRef = useRef<HTMLDivElement>(null);
  const deskInnerRef = useRef<HTMLDivElement>(null);
  const deskScrimRef = useRef<HTMLDivElement>(null);
  const edgeRef = useRef<HTMLDivElement>(null);
  const closeAreaRef = useRef<HTMLButtonElement>(null);

  const [subPageOpen, setSubPageOpen] = useState(false);
  const subPageOpenRef = useRef(false);
  const [refreshTick, setRefreshTick] = useState(0);

  // Single batched summary state so all settings values settle in one commit
  // and real rows never flash into skeletons when the drawer opens.
  const [summary, setSummary] = useState<DeskSummaryState>({
    settings: {},
    modelsReady: null,
    syncOn: null,
  });

  const initialViewportWidth = typeof window !== "undefined" ? window.innerWidth : 393;
  const viewportWidthRef = useRef(initialViewportWidth);
  const travelRef = useRef(drawerTravelWidth(initialViewportWidth));
  const reducedMotionRef = useRef(prefersReducedMotion());
  const relayRef = useRef<DrawerRelayState>({ mode: "idle" });

  // Live compositor state refs (mutated on 60/120Hz frames with zero React renders).
  const liveFractionRef = useRef(0);
  const activeDomRef = useRef(false);
  const stageWillChangeRef = useRef(false);
  const stageInertRef = useRef(false);
  const closeInteractiveRef = useRef(false);
  const stageTransitionRef = useRef("");
  const deskScrimOpacityRef = useRef("0");
  const openerFocusRef = useRef<HTMLElement | null>(null);

  const dragRafRef = useRef<number | null>(null);
  const pendingDragFractionRef = useRef<number | null>(null);
  const springRafRef = useRef<number | null>(null);
  const closeCleanupTimerRef = useRef<number | null>(null);

  const drawer = useDrawerGesture({ width: () => travelRef.current });
  const { open, setOpen } = drawer;

  const cancelAnimations = useCallback(() => {
    if (dragRafRef.current !== null) {
      window.cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
    pendingDragFractionRef.current = null;
    if (springRafRef.current !== null) {
      window.cancelAnimationFrame(springRafRef.current);
      springRafRef.current = null;
    }
    if (closeCleanupTimerRef.current !== null) {
      window.clearTimeout(closeCleanupTimerRef.current);
      closeCleanupTimerRef.current = null;
    }
  }, []);

  const setStageWillChange = useCallback((enabled: boolean) => {
    if (stageWillChangeRef.current === enabled) return;
    stageWillChangeRef.current = enabled;
    const stage = stageRef.current;
    if (stage) stage.style.willChange = enabled ? "transform" : "";
  }, [stageRef]);

  const setStageInert = useCallback((inert: boolean) => {
    if (stageInertRef.current === inert) return;
    stageInertRef.current = inert;
    const stage = stageRef.current;
    if (stage) stage.inert = inert;
  }, [stageRef]);

  const setCloseInteractive = useCallback((interactive: boolean) => {
    if (closeInteractiveRef.current === interactive) return;
    closeInteractiveRef.current = interactive;
    const closeArea = closeAreaRef.current;
    if (closeArea) closeArea.style.pointerEvents = interactive ? "auto" : "none";
  }, []);

  const syncStaticLayoutMetrics = useCallback(() => {
    const vw = window.innerWidth || 393;
    const travel = drawerTravelWidth(vw);
    const reduced = reducedMotionRef.current;
    viewportWidthRef.current = vw;
    travelRef.current = travel;
    const deskInner = deskInnerRef.current;
    const closeArea = closeAreaRef.current;
    if (deskInner) {
      deskInner.style.paddingRight = reduced ? "16px" : `${drawerDeskRightPadding(vw)}px`;
    }
    if (closeArea) {
      closeArea.style.left = `${travel}px`;
      closeArea.dataset.reduced = reduced ? "true" : "false";
    }
  }, []);

  const resetDomToRest = useCallback(() => {
    cancelAnimations();
    activeDomRef.current = false;
    liveFractionRef.current = 0;
    relayRef.current = { mode: "idle" };
    stageWillChangeRef.current = false;
    stageInertRef.current = false;
    closeInteractiveRef.current = false;
    stageTransitionRef.current = "";
    deskScrimOpacityRef.current = "0";

    const root = rootRef.current;
    const stage = stageRef.current;
    const desk = deskRef.current;
    const deskScrim = deskScrimRef.current;
    const closeArea = closeAreaRef.current;
    if (root) delete root.dataset.drawerActive;
    if (stage) {
      stage.classList.remove("phone-drawer-stage-elevated");
      stage.style.transition = "";
      stage.style.transform = "";
      stage.style.transformOrigin = "";
      stage.style.willChange = "";
      stage.style.zIndex = "";
      stage.inert = false;
    }
    if (desk) {
      desk.style.visibility = "hidden";
      desk.style.transition = "";
      desk.style.opacity = "";
      desk.style.transform = "";
      desk.style.willChange = "";
      desk.style.zIndex = "";
      desk.style.width = "";
    }
    if (deskScrim) {
      deskScrim.style.transition = "";
      deskScrim.style.opacity = "0";
    }
    if (closeArea) {
      closeArea.style.pointerEvents = "none";
      closeArea.style.transition = "";
      closeArea.style.opacity = "0";
    }
  }, [cancelAnimations, rootRef, stageRef]);

  const ensureActiveDom = useCallback((reduced: boolean) => {
    const root = rootRef.current;
    const stage = stageRef.current;
    const desk = deskRef.current;
    if (!root || !stage || !desk) return;
    if (activeDomRef.current) return;
    activeDomRef.current = true;
    root.dataset.drawerActive = "true";
    desk.style.visibility = "visible";

    if (reduced) {
      stage.classList.remove("phone-drawer-stage-elevated");
      stage.style.transition = "";
      stage.style.transform = "";
      stage.style.transformOrigin = "";
      stage.style.willChange = "";
      stage.style.zIndex = "";
      desk.style.zIndex = "30";
      desk.style.width = `${travelRef.current}px`;
      desk.style.transform = "";
      return;
    }

    desk.style.zIndex = "0";
    desk.style.width = "";
    desk.style.opacity = "1";
    desk.style.transition = "none";
    stage.style.zIndex = "20";
    stage.style.transformOrigin = "left center";
    stage.style.transition = "none";
    stageTransitionRef.current = "none";
    stage.classList.add("phone-drawer-stage-elevated");
  }, [rootRef, stageRef]);

  const onOpenSettled = useCallback(() => {
    setStageWillChange(false);
    const desk = deskRef.current;
    if (desk) desk.style.willChange = "";
    const deskActive = drawer.getState().open && !subPageOpenRef.current && relayRef.current.mode === "idle";
    setStageInert(deskActive);
    setCloseInteractive(deskActive);
    if (deskActive) {
      // Defer chunk preload and focus measurement until after the opening spring
      // lands so neither parses JS nor calls getClientRects() mid-animation.
      preloadSettingsModal();
      if (desk && !desk.contains(document.activeElement)) {
        openerFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        focusFirstElement(desk);
      }
    }
  }, [drawer, setCloseInteractive, setStageInert, setStageWillChange]);

  /**
   * Hot path for drag & spring frames: mutates ONLY compositor properties
   * (`transform` on stage, plus `transform` on desk & `opacity` on deskScrim
   * when relaying a sub-page). Zero layout writes, zero `borderRadius`, zero `filter`.
   */
  const paintCompositorFrame = useCallback((fraction: number, relay: DrawerRelayState, moving: boolean) => {
    const stage = stageRef.current;
    const desk = deskRef.current;
    const deskScrim = deskScrimRef.current;
    const closeArea = closeAreaRef.current;
    if (!stage || !desk) return;

    const reduced = reducedMotionRef.current;
    ensureActiveDom(reduced);

    if (reduced) {
      desk.style.transition = moving ? "none" : "opacity var(--motion-instant) linear";
      desk.style.opacity = String(fraction);
      if (closeArea) {
        closeArea.style.transition = moving ? "none" : "opacity var(--motion-instant) linear";
        closeArea.style.opacity = String(fraction);
      }
      return;
    }

    const relayProgress =
      relay.mode === "pushed"
        ? 1
        : relay.mode === "dragging"
          ? 1 - relay.fraction
          : 0;

    setStageWillChange(moving);
    if (stageTransitionRef.current !== "none") {
      stageTransitionRef.current = "none";
      stage.style.transition = "none";
    }
    stage.style.transform = drawerStageTransform(fraction, relayProgress, viewportWidthRef.current, false);

    if (relay.mode !== "idle" || desk.style.transform !== "") {
      desk.style.transition = "none";
      desk.style.transform = drawerDeskTransform(fraction, relayProgress, false);
    }
    if (deskScrim) {
      const nextScrim = String(drawerDeskScrimOpacity(relayProgress, false));
      if (deskScrimOpacityRef.current !== nextScrim) {
        deskScrimOpacityRef.current = nextScrim;
        deskScrim.style.transition = "none";
        deskScrim.style.opacity = nextScrim;
      }
    }
  }, [ensureActiveDom, setStageWillChange, stageRef]);

  const paintRelay = useCallback((relay: DrawerRelayState) => {
    const stage = stageRef.current;
    const desk = deskRef.current;
    const deskScrim = deskScrimRef.current;
    if (!stage || !desk) return;

    const reduced = reducedMotionRef.current;
    if (reduced) {
      if (relay.mode === "idle") {
        setStageInert(drawer.getState().open && !subPageOpenRef.current);
        setCloseInteractive(drawer.getState().open && !subPageOpenRef.current);
      } else {
        setStageInert(false);
        setCloseInteractive(false);
      }
      return;
    }

    // Cancel any open/close spring so sub-page relay owns the transform cleanly.
    if (springRafRef.current !== null) {
      window.cancelAnimationFrame(springRafRef.current);
      springRafRef.current = null;
    }
    liveFractionRef.current = 1;
    ensureActiveDom(false);

    const relayProgress =
      relay.mode === "pushed"
        ? 1
        : relay.mode === "dragging"
          ? 1 - relay.fraction
          : 0;

    let stageTransition = "none";
    let deskTransition = "none";
    let scrimTransition = "none";
    if (relay.mode === "pushed" && relay.animate) {
      stageTransition = "transform var(--motion-travel) var(--spring-smooth)";
      deskTransition = "transform var(--motion-travel) var(--spring-smooth)";
      scrimTransition = "opacity var(--motion-travel) linear";
    } else if (relay.mode === "returning" && relay.animate) {
      stageTransition = "transform var(--motion-base) var(--spring-smooth)";
      deskTransition = "transform var(--motion-base) var(--spring-smooth)";
      scrimTransition = "opacity var(--motion-base) linear";
    }

    desk.style.willChange = relay.mode === "idle" ? "" : "transform";
    desk.style.transition = deskTransition;
    desk.style.transform = drawerDeskTransform(1, relayProgress, false);

    if (deskScrim) {
      const nextScrim = String(drawerDeskScrimOpacity(relayProgress, false));
      deskScrimOpacityRef.current = nextScrim;
      deskScrim.style.transition = scrimTransition;
      deskScrim.style.opacity = nextScrim;
    }

    setStageWillChange(relay.mode === "dragging");
    stageTransitionRef.current = stageTransition;
    stage.style.transition = stageTransition;
    stage.style.transform = drawerStageTransform(1, relayProgress, viewportWidthRef.current, false);

    const deskOnTop = drawer.getState().open && !subPageOpenRef.current && relay.mode === "idle";
    setStageInert(deskOnTop);
    setCloseInteractive(deskOnTop);
  }, [drawer, ensureActiveDom, setCloseInteractive, setStageInert, setStageWillChange, stageRef]);

  const startSpringSettle = useCallback((targetOpen: boolean, releaseVelocityPxPerMs: number) => {
    cancelAnimations();
    const targetFraction = targetOpen ? 1 : 0;
    const reduced = reducedMotionRef.current;

    if (reduced) {
      if (!targetOpen) {
        if (!activeDomRef.current) {
          resetDomToRest();
          return;
        }
        setStageInert(false);
        setCloseInteractive(false);
        const desk = deskRef.current;
        const closeArea = closeAreaRef.current;
        if (desk) {
          desk.style.transition = "opacity var(--motion-instant) linear";
          desk.style.opacity = "0";
        }
        if (closeArea) {
          closeArea.style.transition = "opacity var(--motion-instant) linear";
          closeArea.style.opacity = "0";
        }
        closeCleanupTimerRef.current = window.setTimeout(() => {
          if (!drawer.getState().open && !drawer.getState().dragging) resetDomToRest();
        }, motionDuration("instant") + 20);
        return;
      }
      liveFractionRef.current = 1;
      paintCompositorFrame(1, relayRef.current, false);
      onOpenSettled();
      return;
    }

    const startFraction = liveFractionRef.current;
    const travel = Math.max(1, travelRef.current);
    const v0PerSec = (releaseVelocityPxPerMs * 1000) / travel;

    // Already at rest target with negligible velocity: settle synchronously.
    if (Math.abs(startFraction - targetFraction) <= 0.001 && Math.abs(v0PerSec) < 0.05) {
      if (targetOpen) {
        liveFractionRef.current = 1;
        paintCompositorFrame(1, relayRef.current, false);
        onOpenSettled();
      } else {
        resetDomToRest();
      }
      return;
    }

    setCloseInteractive(false);
    if (!targetOpen) setStageInert(false);

    const omega = targetOpen ? DRAWER_SPRING_OMEGA_OPEN : DRAWER_SPRING_OMEGA_CLOSE;
    const startTime = performance.now();

    const tick = (now: number) => {
      const elapsedSec = Math.max(0, (now - startTime) / 1000);
      const step = stepCriticallyDampedSpring(startFraction, targetFraction, v0PerSec, elapsedSec, omega);
      liveFractionRef.current = step.fraction;

      if (step.settled) {
        springRafRef.current = null;
        if (targetOpen) {
          paintCompositorFrame(1, relayRef.current, false);
          onOpenSettled();
        } else {
          resetDomToRest();
        }
        return;
      }

      paintCompositorFrame(step.fraction, relayRef.current, true);
      springRafRef.current = window.requestAnimationFrame(tick);
    };

    // Paint the first spring frame immediately if starting from rest (e.g. avatar tap)
    // so there is zero 16ms dead delay before motion begins.
    paintCompositorFrame(startFraction, relayRef.current, true);
    springRafRef.current = window.requestAnimationFrame(tick);
  }, [
    cancelAnimations,
    drawer,
    onOpenSettled,
    paintCompositorFrame,
    resetDomToRest,
    setCloseInteractive,
    setStageInert,
  ]);

  const handleGestureFrame = useCallback((state: DrawerGestureState) => {
    if (state.dragging) {
      if (relayRef.current.mode !== "idle") relayRef.current = { mode: "idle" };
      if (springRafRef.current !== null) {
        window.cancelAnimationFrame(springRafRef.current);
        springRafRef.current = null;
      }
      if (closeCleanupTimerRef.current !== null) {
        window.clearTimeout(closeCleanupTimerRef.current);
        closeCleanupTimerRef.current = null;
      }
      setCloseInteractive(false);
      liveFractionRef.current = state.fraction;
      pendingDragFractionRef.current = state.fraction;
      // Coalesce multiple high-rate touch/pointer events to one compositor write per vsync.
      if (dragRafRef.current === null) {
        dragRafRef.current = window.requestAnimationFrame(() => {
          dragRafRef.current = null;
          const fraction = pendingDragFractionRef.current;
          if (fraction === null) return;
          pendingDragFractionRef.current = null;
          paintCompositorFrame(fraction, relayRef.current, true);
        });
      }
      return;
    }

    // Gesture released or programmatic `setOpen`: hand off to the velocity-preserving spring.
    startSpringSettle(state.open, state.velocity);
  }, [paintCompositorFrame, setCloseInteractive, startSpringSettle]);

  // Wire gesture frames, viewport resize, and reduced-motion preference once.
  useLayoutEffect(() => {
    syncStaticLayoutMetrics();
    const state = drawer.getState();
    if (state.open) {
      liveFractionRef.current = 1;
      paintCompositorFrame(1, relayRef.current, false);
      onOpenSettled();
    } else {
      resetDomToRest();
    }

    const unsubscribe = drawer.subscribe(handleGestureFrame);

    const onResize = () => {
      syncStaticLayoutMetrics();
      if (activeDomRef.current && springRafRef.current === null) {
        if (relayRef.current.mode !== "idle") {
          paintRelay(relayRef.current);
        } else {
          paintCompositorFrame(liveFractionRef.current, relayRef.current, drawer.getState().dragging);
        }
      }
    };

    const motionQuery =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    const onMotionChange = () => {
      reducedMotionRef.current = motionQuery ? motionQuery.matches : false;
      activeDomRef.current = false;
      syncStaticLayoutMetrics();
      if (drawer.getState().open) {
        liveFractionRef.current = 1;
        paintCompositorFrame(1, relayRef.current, false);
        onOpenSettled();
      } else {
        resetDomToRest();
      }
    };

    window.addEventListener("resize", onResize);
    motionQuery?.addEventListener("change", onMotionChange);
    return () => {
      unsubscribe();
      window.removeEventListener("resize", onResize);
      motionQuery?.removeEventListener("change", onMotionChange);
      resetDomToRest();
    };
  }, [
    drawer,
    handleGestureFrame,
    onOpenSettled,
    paintCompositorFrame,
    paintRelay,
    resetDomToRest,
    syncStaticLayoutMetrics,
  ]);

  // Register this drawer as the narrow Home `"root"` settings surface + relay receiver.
  useEffect(() => {
    return registerSettingsDrawer({
      open: () => {
        relayRef.current = { mode: "idle" };
        subPageOpenRef.current = false;
        setSubPageOpen(false);
        setOpen(true);
      },
      closeImmediate: () => {
        subPageOpenRef.current = false;
        setSubPageOpen(false);
        relayRef.current = { mode: "idle" };
        setOpen(false);
        resetDomToRest();
      },
      setRelay: (next) => {
        if (!subPageOpenRef.current) return;
        relayRef.current = next;
        paintRelay(next);
      },
      notifySubPageClosed: () => {
        subPageOpenRef.current = false;
        setSubPageOpen(false);
        relayRef.current = { mode: "idle" };
        paintRelay({ mode: "idle" });
        setRefreshTick((n) => n + 1);
      },
    });
  }, [paintRelay, resetDomToRest, setOpen]);

  // Pre-warm settings summaries once on mount (and refresh after returning from
  // a sub-page) in a single batched commit so opening the drawer never triggers
  // skeleton flashes or mid-animation React re-renders.
  useEffect(() => {
    if (subPageOpen) return;
    let live = true;
    const loadSummaries = async () => {
      const [allSettings, profiles, syncStatus] = await Promise.all([
        getAllSettings().catch(() => null),
        invoke<{ enabled: boolean }[]>("ai_list_profiles").catch(() => null),
        platform.syncMethod !== "none"
          ? invoke<{ sync_enabled: boolean }>("sync_status").catch(() => null)
          : Promise.resolve(null),
      ]);
      if (!live) return;
      setSummary((prev) => ({
        settings: allSettings ?? prev.settings,
        modelsReady: profiles ? profiles.some((profile) => profile.enabled) : prev.modelsReady,
        syncOn: syncStatus ? syncStatus.sync_enabled : prev.syncOn,
      }));
    };
    void loadSummaries();
    const unlisten = listenForSettingsChanged((values) => {
      if (live) {
        setSummary((prev) => ({
          ...prev,
          settings: applySettingsChange(prev.settings, values),
        }));
      }
    });
    return () => {
      live = false;
      void unlisten.then((stop) => stop()).catch(() => {});
    };
  }, [subPageOpen, refreshTick]);

  // Touch-first hybrid gesture tracking:
  // - Real mobile touch uses `touchstart` (passive) + dynamically attached
  //   `touchmove` ({ passive: false }) ONLY while a candidate/active drawer
  //   touch is live. Once horizontal drag claims, `preventDefault()` prevents
  //   iOS WKWebView rubber-banding and `touchcancel`; once vertical scroll
  //   wins, `touchmove` detaches immediately so vertical scrolling pays zero
  //   non-passive cost.
  // - Mid-flight spring animations can be caught anywhere on screen with zero
  //   jump via `drawer.interruptAt(liveFraction)`.
  // - Mouse and synthetic PointerEvents (including headless E2E tests) flow
  //   through the fallback pointer listeners while duplicate touch-originated
  //   pointer events are suppressed.
  useEffect(() => {
    let swallowClick = false;
    let activeTouchId: number | null = null;
    let touchActive = false;
    let lastTouchEndAt = 0;

    const isIn = (el: Element | null, target: EventTarget | null) =>
      target instanceof Node && Boolean(el?.contains(target));

    const canStartFromStage = (target: EventTarget | null): boolean => {
      if (!(target instanceof Element)) return false;
      const stage = stageRef.current;
      if (!stage || !stage.contains(target)) return false;
      if (target.closest(INTERACTIVE_SWIPE_IGNORE)) return false;
      if (hasHorizontalScrollAncestor(target, stage)) return false;
      return true;
    };

    const beginCandidate = (input: DrawerPointerInput, target: EventTarget | null): boolean => {
      swallowClick = false;
      if (subPageOpenRef.current) return false;

      // Mid-flight catch: stop the running spring in place and hand its live
      // fraction directly to the gesture controller with zero jump.
      if (
        springRafRef.current !== null &&
        liveFractionRef.current > 0 &&
        liveFractionRef.current < 1 &&
        isIn(rootRef.current, target)
      ) {
        window.cancelAnimationFrame(springRafRef.current);
        springRafRef.current = null;
        drawer.interruptAt(liveFractionRef.current);
        return drawer.onPointerDown(input, { allowAnywhere: true });
      }

      if (drawer.getState().open) {
        if (isIn(deskRef.current, target) || isIn(closeAreaRef.current, target) || isIn(stageRef.current, target)) {
          return drawer.onPointerDown(input);
        }
        return false;
      }

      if (isIn(edgeRef.current, target)) {
        return drawer.onPointerDown(input);
      }

      if (canStartFromStage(target)) {
        return drawer.onPointerDown(input, { allowAnywhere: true });
      }

      return false;
    };

    const findTouch = (list: TouchList, id: number): Touch | null => {
      for (let i = 0; i < list.length; i += 1) {
        if (list[i].identifier === id) return list[i];
      }
      return null;
    };

    const detachActiveTouch = () => {
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", onTouchEnd);
      window.removeEventListener("touchcancel", onTouchCancel);
      activeTouchId = null;
      touchActive = false;
    };

    const onTouchMove = (event: TouchEvent) => {
      if (activeTouchId === null || subPageOpenRef.current) {
        detachActiveTouch();
        return;
      }
      const touch = findTouch(event.touches, activeTouchId);
      if (!touch) return;
      drawer.onPointerMove({
        pointerId: activeTouchId,
        clientX: touch.clientX,
        clientY: touch.clientY,
      });
      const phase = drawer.getPhase();
      if (phase === "dragging") {
        swallowClick = true;
        if (event.cancelable) event.preventDefault();
      } else if (phase === "rejected") {
        // Vertical scroll won: remove non-passive listener immediately so the
        // rest of the scroll runs on the compositor with zero JS blocking.
        window.removeEventListener("touchmove", onTouchMove);
      }
    };

    const onTouchEnd = (event: TouchEvent) => {
      if (activeTouchId === null) return;
      const touch = findTouch(event.changedTouches, activeTouchId);
      if (!touch) return;
      const id = activeTouchId;
      detachActiveTouch();
      lastTouchEndAt = performance.now();
      if (!subPageOpenRef.current) {
        drawer.onPointerUp({ pointerId: id, clientX: touch.clientX, clientY: touch.clientY });
      }
    };

    const onTouchCancel = (event: TouchEvent) => {
      if (activeTouchId === null) return;
      const touch = findTouch(event.changedTouches, activeTouchId);
      const id = activeTouchId;
      detachActiveTouch();
      lastTouchEndAt = performance.now();
      if (!subPageOpenRef.current) {
        drawer.onPointerCancel({
          pointerId: id,
          clientX: touch?.clientX ?? 0,
          clientY: touch?.clientY ?? 0,
        });
      }
    };

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1 || activeTouchId !== null) return;
      const touch = event.touches[0];
      const accepted = beginCandidate(
        { pointerId: touch.identifier, clientX: touch.clientX, clientY: touch.clientY },
        event.target,
      );
      if (!accepted) return;
      activeTouchId = touch.identifier;
      touchActive = true;
      window.addEventListener("touchmove", onTouchMove, { passive: false });
      window.addEventListener("touchend", onTouchEnd, { passive: true });
      window.addEventListener("touchcancel", onTouchCancel, { passive: true });
    };

    const shouldSkipPointer = (event: PointerEvent) =>
      touchActive || (event.pointerType === "touch" && performance.now() - lastTouchEndAt < TOUCH_POINTER_SUPPRESS_MS);

    const pointerInput = (event: PointerEvent): DrawerPointerInput => ({
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
    });

    const onPointerDown = (event: PointerEvent) => {
      if (shouldSkipPointer(event)) return;
      beginCandidate(pointerInput(event), event.target);
    };
    const onPointerMove = (event: PointerEvent) => {
      if (shouldSkipPointer(event) || subPageOpenRef.current) return;
      drawer.onPointerMove(pointerInput(event));
      if (drawer.getState().dragging) swallowClick = true;
    };
    const onPointerUp = (event: PointerEvent) => {
      if (shouldSkipPointer(event) || subPageOpenRef.current) return;
      drawer.onPointerUp(pointerInput(event));
    };
    const onPointerCancel = (event: PointerEvent) => {
      if (shouldSkipPointer(event) || subPageOpenRef.current) return;
      drawer.onPointerCancel(pointerInput(event));
    };
    const onClick = (event: MouseEvent) => {
      if (!swallowClick) return;
      swallowClick = false;
      event.stopPropagation();
      event.preventDefault();
    };

    window.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    window.addEventListener("click", onClick, true);
    return () => {
      detachActiveTouch();
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("click", onClick, true);
    };
  }, [drawer, rootRef, stageRef]);

  // Keyboard layer when the Settings Desk itself is on top (suspended while a
  // SettingsModal sub-page sits above it so Escape steps back inside the modal).
  useEffect(() => {
    if (!open || subPageOpen) return;
    const desk = deskRef.current;
    const pop = pushKeyLayer({
      onEscape: () => setOpen(false),
      onTab: (event) => trapTabKey(event, desk),
    });
    return () => {
      pop();
      if (!subPageOpenRef.current && desk?.contains(document.activeElement)) {
        openerFocusRef.current?.focus({ preventScroll: true });
        openerFocusRef.current = null;
      }
    };
  }, [open, subPageOpen, setOpen]);

  const homes = useMemo(() => availableHomes(isPaneAvailable), []);
  const rootGroups = useMemo(
    () =>
      SETTINGS_HOME_GROUPS
        .map((ids) => homes.filter((home) => ids.includes(home.id)))
        .filter((group) => group.length > 0),
    [homes],
  );

  const displayName = userName || summary.settings.user_name || t("settings.general.displayNameDefault");

  const rowValue = (home: SettingsHome): string | undefined => {
    if (home.id === "general") {
      const language = summary.settings.language || i18n.language;
      return LANGUAGE_OPTIONS.find((option) => option.value === language)?.label;
    }
    if (home.id === "learning") return summary.settings.cefr_level || undefined;
    if (home.id === "ai" && summary.modelsReady !== null) {
      return t(summary.modelsReady ? "settings.rootValue.modelsConnected" : "settings.rootValue.modelsNone");
    }
    if (home.id === "library" && summary.syncOn !== null) {
      return t(summary.syncOn ? "settings.rootValue.syncOn" : "settings.rootValue.syncOff");
    }
    return undefined;
  };

  const openHomeEntry = (home: SettingsHome) => {
    subPageOpenRef.current = true;
    setSubPageOpen(true);
    if (hasPaneList(home)) {
      if (home.id === "advanced") {
        openSettingsFromDrawer({ destination: "advanced" });
      } else {
        openSettingsFromDrawer({ listHome: home.id });
      }
      return;
    }
    const entry = homeEntry(home);
    openSettingsFromDrawer({
      destination: entry.view ? { section: entry.section, view: entry.view } : entry.section,
    });
  };

  const openDisplayName = () => {
    subPageOpenRef.current = true;
    setSubPageOpen(true);
    openSettingsFromDrawer({ destination: "general", focusDisplayName: true });
  };

  return (
    <>
      {/* Left-edge drag strip, active across all five Home tabs when the drawer is closed. */}
      <div
        ref={edgeRef}
        aria-hidden="true"
        style={EDGE_ZONE_STYLE}
        className="fixed inset-y-0 left-0 z-40 touch-none"
      />

      {/* Settings Desk underneath the pushed Home card (or fading in under reduced motion). */}
      <div
        ref={deskRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("settings.title")}
        inert={!open || subPageOpen}
        style={{ visibility: "hidden" }}
        className="settings-scope overflow-clip-safe fixed inset-0 z-0 flex flex-col bg-bg-page outline-none"
      >
        <div
          ref={deskInnerRef}
          className="min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-contain pl-[max(16px,var(--spacing-safe-left))] pt-[calc(var(--spacing-safe-top)+12px)] pb-[calc(var(--spacing-safe-bottom)+24px)]"
        >
          <div className="mb-4 flex items-center justify-between gap-2 px-0.5">
            <h2 className="text-headline font-semibold tracking-[-0.3px] text-text-primary">
              {t("settings.title")}
            </h2>
            <button
              type="button"
              data-haptic="light"
              data-settings-profile=""
              onClick={openDisplayName}
              aria-label={t("drawer.editDisplayName")}
              className="pressable flex min-h-10 max-w-[160px] cursor-pointer items-center gap-2 rounded-full bg-bg-surface py-1.5 pl-1.5 pr-3 text-left hover:bg-bg-input active:bg-bg-input"
            >
              <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-text-primary font-serif text-caption font-semibold text-bg-page">
                {avatarInitials(displayName)}
              </span>
              <span className="min-w-0 truncate text-body font-medium text-text-primary">
                {displayName}
              </span>
            </button>
          </div>

          {rootGroups.map((group) => (
            <Block key={group[0].id} divided className="mb-3.5 last:mb-0">
              {group.map((home) => {
                const Icon = home.icon;
                const value = rowValue(home);
                return (
                  <button
                    key={home.id}
                    type="button"
                    data-haptic="light"
                    data-press="none"
                    data-settings-home={home.id}
                    onClick={() => openHomeEntry(home)}
                    className="flex min-h-12 w-full cursor-pointer items-center gap-3 px-3.5 py-2.5 text-left text-callout font-medium text-text-primary hover:bg-bg-input active:bg-bg-input touch:text-subhead"
                  >
                    <span
                      aria-hidden="true"
                      // design-exempt: white glyph on fixed earth-tone settings icon tile in both light and dark
                      className="flex size-7 shrink-0 items-center justify-center rounded-item text-white"
                      style={{ backgroundColor: home.tile }}
                    >
                      <Icon size={16} strokeWidth={2} />
                    </span>
                    <span className="min-w-0 truncate">{t(home.labelKey)}</span>
                    {value && (
                      <span className="ml-auto max-w-[120px] shrink-0 truncate pl-2 text-body font-normal text-text-muted">
                        {value}
                      </span>
                    )}
                    <ChevronRight
                      size={16}
                      aria-hidden="true"
                      className={`${value ? "" : "ml-auto "}shrink-0 text-text-muted/55`}
                    />
                  </button>
                );
              })}
            </Block>
          ))}
        </div>

        {/* Compositor-only dimming scrim for sub-page relay (replaces `filter: brightness(...)`). */}
        <div
          ref={deskScrimRef}
          aria-hidden="true"
          style={{ opacity: 0 }}
          className="phone-drawer-desk-scrim pointer-events-none absolute inset-0 z-10"
        />
      </div>

      {/* Tap/drag hit area over the peeking Home card (and warm scrim under reduced motion). */}
      <button
        ref={closeAreaRef}
        type="button"
        data-haptic="select"
        data-press="none"
        tabIndex={open && !subPageOpen ? 0 : -1}
        aria-hidden={!open || subPageOpen}
        aria-label={t("drawer.returnHome")}
        onClick={() => setOpen(false)}
        style={{ pointerEvents: "none", opacity: 0 }}
        className="phone-drawer-close-area fixed inset-y-0 right-0 z-30 cursor-pointer touch-none"
      />
    </>
  );
});

export default PhoneDrawer;
