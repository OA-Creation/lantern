import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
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
  drawerDeskFrame,
  drawerDeskRightPadding,
  drawerStageFrame,
  drawerTravelWidth,
} from "./phone-drawer-motion";
import {
  useDrawerGesture,
  DRAWER_EDGE_ZONE_PX,
  DRAWER_SETTLE_MS,
  type DrawerGestureState,
} from "../hooks/useDrawerGesture";

interface PhoneDrawerProps {
  rootRef: RefObject<HTMLDivElement | null>;
  stageRef: RefObject<HTMLDivElement | null>;
  userName: string;
}

const EDGE_ZONE_STYLE = { width: DRAWER_EDGE_ZONE_PX } as const;

function isPaneAvailable(pane: SettingsPane): boolean {
  if (pane.section === "mcp") return platform.hasMcpIntegration;
  if (pane.section === "services" && pane.view) return isServicesViewAvailable(pane.view as ServicesView);
  return true;
}

/**
 * Scheme 1 「推页桌面 · 满屏接力」 — the phone's left-edge settings drawer on Home.
 *
 * Swiping right from the 20px left edge on any of Home's five bottom tabs (or
 * tapping the Home avatar button) pushes the Home stage to the right as a
 * rounded 0.92× paper card, revealing the `.settings-scope` Settings Desk
 * underneath. Tapping any settings home (or the top reader chip) hands off to
 * `SettingsModal` at full width while the Home card glides off the right edge;
 * swiping or tapping back from level 1 relays smoothly back to this desk.
 *
 * Under `prefers-reduced-motion: reduce`, the Home stage stays still (no scale
 * or translate) and the Settings Desk fades in over `--motion-instant`.
 */
export default function PhoneDrawer({ rootRef, stageRef, userName }: PhoneDrawerProps) {
  const { t, i18n } = useTranslation();
  const deskRef = useRef<HTMLDivElement>(null);
  const deskInnerRef = useRef<HTMLDivElement>(null);
  const edgeRef = useRef<HTMLDivElement>(null);
  const closeAreaRef = useRef<HTMLButtonElement>(null);

  const [subPageOpen, setSubPageOpen] = useState(false);
  const subPageOpenRef = useRef(false);
  const [refreshTick, setRefreshTick] = useState(0);

  // Settings Desk values (loaded on first open and refreshed when returning from a sub-page).
  const [settings, setSettings] = useState<Record<string, string>>({});
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [modelsReady, setModelsReady] = useState<boolean | null>(null);
  const [syncOn, setSyncOn] = useState<boolean | null>(null);

  const initialViewportWidth = typeof window !== "undefined" ? window.innerWidth : 393;
  const viewportWidthRef = useRef(initialViewportWidth);
  const travelRef = useRef(drawerTravelWidth(initialViewportWidth));
  const relayRef = useRef<DrawerRelayState>({ mode: "idle" });
  const wasActiveRef = useRef(false);
  const closeCleanupTimerRef = useRef<number | null>(null);

  const drawer = useDrawerGesture({ width: () => travelRef.current });
  const { open, setOpen } = drawer;

  const clearCloseTimer = useCallback(() => {
    if (closeCleanupTimerRef.current !== null) {
      window.clearTimeout(closeCleanupTimerRef.current);
      closeCleanupTimerRef.current = null;
    }
  }, []);

  const resetDomToRest = useCallback(() => {
    clearCloseTimer();
    wasActiveRef.current = false;
    relayRef.current = { mode: "idle" };
    const root = rootRef.current;
    const stage = stageRef.current;
    const desk = deskRef.current;
    const closeArea = closeAreaRef.current;
    if (root) delete root.dataset.drawerActive;
    if (stage) {
      stage.classList.remove("phone-drawer-stage-elevated");
      stage.style.transition = "";
      stage.style.transform = "";
      stage.style.transformOrigin = "";
      stage.style.borderRadius = "";
      stage.style.overflow = "";
      stage.style.zIndex = "";
      stage.inert = false;
    }
    if (desk) {
      desk.style.visibility = "hidden";
      desk.style.transition = "";
      desk.style.opacity = "";
      desk.style.transform = "";
      desk.style.filter = "";
      desk.style.zIndex = "";
      desk.style.width = "";
    }
    if (closeArea) {
      closeArea.style.pointerEvents = "none";
      closeArea.style.opacity = "0";
    }
  }, [clearCloseTimer, rootRef, stageRef]);

  const paintAll = useCallback((state: DrawerGestureState, relay: DrawerRelayState) => {
    const root = rootRef.current;
    const stage = stageRef.current;
    const desk = deskRef.current;
    const deskInner = deskInnerRef.current;
    const closeArea = closeAreaRef.current;
    if (!root || !stage || !desk) return;

    const reduced = prefersReducedMotion();
    const vw = viewportWidthRef.current;
    const travel = travelRef.current;

    const relayProgress =
      relay.mode === "pushed"
        ? 1
        : relay.mode === "dragging"
          ? 1 - relay.fraction
          : 0;

    if (deskInner) {
      deskInner.style.paddingRight = reduced ? "16px" : `${drawerDeskRightPadding(vw)}px`;
    }
    if (closeArea) {
      closeArea.style.left = `${travel}px`;
      closeArea.dataset.reduced = reduced ? "true" : "false";
    }

    // Closing back to Home from an active state: let the close transition finish
    // before stripping `transform` / `data-drawer-active` / hiding the desk.
    if (state.fraction <= 0 && !state.dragging) {
      if (!wasActiveRef.current) {
        resetDomToRest();
        return;
      }
      clearCloseTimer();
      stage.inert = false;
      if (closeArea) {
        closeArea.style.pointerEvents = "none";
        closeArea.style.transition = `opacity var(--motion-instant) linear`;
        closeArea.style.opacity = "0";
      }
      if (reduced) {
        desk.style.transition = "opacity var(--motion-instant) linear";
        desk.style.opacity = "0";
        closeCleanupTimerRef.current = window.setTimeout(() => {
          if (drawer.getState().fraction <= 0 && !drawer.getState().dragging) resetDomToRest();
        }, motionDuration("instant") + 20);
      } else {
        const closeCurve = `${DRAWER_SETTLE_MS}ms var(--ease-out-soft)`;
        stage.style.transition = `transform ${closeCurve}, border-radius ${closeCurve}, box-shadow ${closeCurve}`;
        stage.style.transform = "translate3d(0px, 0, 0) scale(1)";
        stage.style.borderRadius = "0px";
        stage.classList.remove("phone-drawer-stage-elevated");
        closeCleanupTimerRef.current = window.setTimeout(() => {
          if (drawer.getState().fraction <= 0 && !drawer.getState().dragging) resetDomToRest();
        }, DRAWER_SETTLE_MS + 20);
      }
      return;
    }

    // Active (dragging, settled open, or relaying a sub-page).
    clearCloseTimer();
    wasActiveRef.current = true;
    root.dataset.drawerActive = "true";
    desk.style.visibility = "visible";

    const stageFrame = drawerStageFrame(state.fraction, relayProgress, vw, reduced);
    const deskFrame = drawerDeskFrame(state.fraction, relayProgress, reduced);

    if (reduced) {
      // Reduced motion: Home never scales or moves; Settings Desk fades in on top.
      stage.classList.remove("phone-drawer-stage-elevated");
      stage.style.transition = "";
      stage.style.transform = "";
      stage.style.transformOrigin = "";
      stage.style.borderRadius = "";
      stage.style.overflow = "";
      stage.style.zIndex = "";
      stage.inert = state.open && !subPageOpenRef.current;

      desk.style.zIndex = "30";
      desk.style.width = `${travel}px`;
      desk.style.transform = "";
      desk.style.filter = "";
      desk.style.transition = state.dragging ? "none" : "opacity var(--motion-instant) linear";
      desk.style.opacity = String(deskFrame.opacity);

      if (closeArea) {
        const showClose = state.open && !state.dragging && !subPageOpenRef.current;
        closeArea.style.pointerEvents = showClose ? "auto" : "none";
        closeArea.style.transition = state.dragging ? "none" : "opacity var(--motion-instant) linear";
        closeArea.style.opacity = String(state.fraction);
      }
      return;
    }

    // Normal motion: Settings Desk sits underneath (`z-0`), Home card sits above (`z-20`).
    desk.style.zIndex = "0";
    desk.style.width = "";
    desk.style.opacity = "1";

    let stageTransition = "none";
    let deskTransition = "none";
    if (!state.dragging) {
      if (relay.mode === "pushed" && relay.animate) {
        stageTransition = "transform var(--motion-travel) var(--spring-smooth)";
        deskTransition =
          "transform var(--motion-travel) var(--spring-smooth), filter var(--motion-travel) var(--spring-smooth)";
      } else if (relay.mode === "returning" && relay.animate) {
        stageTransition = "transform var(--motion-base) var(--spring-smooth)";
        deskTransition =
          "transform var(--motion-base) var(--spring-smooth), filter var(--motion-base) var(--spring-smooth)";
      } else if (relay.mode === "idle") {
        stageTransition =
          "transform var(--motion-base) var(--spring-smooth), border-radius var(--motion-base) var(--spring-smooth), box-shadow var(--motion-base) var(--spring-smooth)";
        deskTransition = "none";
      }
    }

    desk.style.transition = deskTransition;
    desk.style.transform = deskFrame.transform;
    desk.style.filter = deskFrame.filter;

    stage.style.zIndex = "20";
    stage.style.transformOrigin = "left center";
    stage.style.overflow = "hidden";
    stage.style.transition = stageTransition;
    stage.style.transform = stageFrame.transform;
    stage.style.borderRadius = stageFrame.borderRadius;
    stage.classList.toggle("phone-drawer-stage-elevated", stageFrame.elevated);
    stage.inert = state.open && !subPageOpenRef.current;

    if (closeArea) {
      const showClose = state.open && !state.dragging && !subPageOpenRef.current && relay.mode === "idle";
      closeArea.style.pointerEvents = showClose ? "auto" : "none";
      closeArea.style.transition = "none";
      closeArea.style.opacity = "0";
    }
  }, [clearCloseTimer, drawer, resetDomToRest, rootRef, stageRef]);

  // Wire gesture frames and window resize directly to inline styles (60fps, zero React re-render).
  useLayoutEffect(() => {
    const measure = () => {
      viewportWidthRef.current = window.innerWidth || 393;
      travelRef.current = drawerTravelWidth(viewportWidthRef.current);
      paintAll(drawer.getState(), relayRef.current);
    };
    measure();
    const unsubscribe = drawer.subscribe((state) => {
      if (state.dragging && relayRef.current.mode !== "idle") {
        relayRef.current = { mode: "idle" };
      }
      paintAll(state, relayRef.current);
    });
    window.addEventListener("resize", measure);
    return () => {
      unsubscribe();
      window.removeEventListener("resize", measure);
      resetDomToRest();
    };
  }, [drawer, paintAll, resetDomToRest]);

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
        paintAll(drawer.getState(), next);
      },
      notifySubPageClosed: () => {
        subPageOpenRef.current = false;
        setSubPageOpen(false);
        relayRef.current = { mode: "idle" };
        paintAll(drawer.getState(), { mode: "idle" });
        setRefreshTick((n) => n + 1);
      },
    });
  }, [drawer, paintAll, resetDomToRest, setOpen]);

  // Preload the lazy SettingsModal chunk as soon as the drawer opens so tapping
  // any row relays immediately without a Suspense pause.
  useEffect(() => {
    if (open) preloadSettingsModal();
  }, [open]);

  // Refresh settings summaries whenever the desk opens or returns from a sub-page.
  useEffect(() => {
    if (!open || subPageOpen) return;
    let live = true;
    getAllSettings()
      .then((all) => {
        if (!live) return;
        setSettings(all);
        setSettingsLoaded(true);
      })
      .catch(() => {
        if (live) setSettingsLoaded(true);
      });
    invoke<{ enabled: boolean }[]>("ai_list_profiles")
      .then((profiles) => {
        if (live) setModelsReady(profiles.some((profile) => profile.enabled));
      })
      .catch(() => {});
    if (platform.syncMethod !== "none") {
      invoke<{ sync_enabled: boolean }>("sync_status")
        .then((status) => {
          if (live) setSyncOn(status.sync_enabled);
        })
        .catch(() => {});
    }
    const unlisten = listenForSettingsChanged((values) => {
      if (live) setSettings((prev) => applySettingsChange(prev, values));
    });
    return () => {
      live = false;
      void unlisten.then((stop) => stop()).catch(() => {});
    };
  }, [open, subPageOpen, refreshTick]);

  // Window pointer tracking: left-edge strip opens the drawer from any of the
  // five Home tabs; when open (and no sub-page is on top), dragging left on
  // either the desk or the peeking Home card closes it smoothly.
  useEffect(() => {
    let swallowClick = false;
    const ours = (target: EventTarget | null) =>
      target instanceof Node &&
      [edgeRef.current, deskRef.current, closeAreaRef.current].some((el) => el?.contains(target));
    const input = (event: PointerEvent) => ({
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
    });
    const down = (event: PointerEvent) => {
      swallowClick = false;
      if (subPageOpenRef.current) return;
      if (!ours(event.target)) return;
      drawer.onPointerDown(input(event));
    };
    const move = (event: PointerEvent) => {
      if (subPageOpenRef.current) return;
      drawer.onPointerMove(input(event));
      if (drawer.getState().dragging) swallowClick = true;
    };
    const up = (event: PointerEvent) => {
      if (subPageOpenRef.current) return;
      drawer.onPointerUp(input(event));
    };
    const cancel = (event: PointerEvent) => {
      if (subPageOpenRef.current) return;
      drawer.onPointerCancel(input(event));
    };
    const click = (event: MouseEvent) => {
      if (!swallowClick) return;
      swallowClick = false;
      event.stopPropagation();
      event.preventDefault();
    };
    window.addEventListener("pointerdown", down);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("click", click, true);
    return () => {
      window.removeEventListener("pointerdown", down);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("click", click, true);
    };
  }, [drawer]);

  // Keyboard layer when the Settings Desk itself is on top (suspended while a
  // SettingsModal sub-page sits above it so Escape steps back inside the modal).
  useEffect(() => {
    if (!open || subPageOpen) return;
    const desk = deskRef.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    focusFirstElement(desk);
    const pop = pushKeyLayer({
      onEscape: () => setOpen(false),
      onTab: (event) => trapTabKey(event, desk),
    });
    return () => {
      pop();
      if (!subPageOpenRef.current && desk?.contains(document.activeElement)) {
        opener?.focus({ preventScroll: true });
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

  const displayName = userName || settings.user_name || t("settings.general.displayNameDefault");

  const rowValue = (home: SettingsHome): string | undefined => {
    if (home.id === "general") {
      const language = settings.language || i18n.language;
      return LANGUAGE_OPTIONS.find((option) => option.value === language)?.label;
    }
    if (home.id === "learning") return settings.cefr_level || undefined;
    if (home.id === "ai" && modelsReady !== null) {
      return t(modelsReady ? "settings.rootValue.modelsConnected" : "settings.rootValue.modelsNone");
    }
    if (home.id === "library" && syncOn !== null) {
      return t(syncOn ? "settings.rootValue.syncOn" : "settings.rootValue.syncOff");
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
        className="fixed inset-y-0 left-0 z-40 touch-pan-y"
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
                if (!settingsLoaded && open) {
                  return (
                    <div
                      key={home.id}
                      aria-hidden="true"
                      className="flex min-h-12 items-center gap-3 px-3.5 py-2.5"
                    >
                      <span className="h-3 rounded-item bg-bg-input" style={{ width: home.skeletonWidth }} />
                    </div>
                  );
                }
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
        className="phone-drawer-close-area fixed inset-y-0 right-0 z-30 cursor-pointer touch-pan-y"
      />
    </>
  );
}
