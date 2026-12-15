import { useEffect, useLayoutEffect, useRef } from "react";

/**
 * Stack-ordered outside-press dismissal for floating menus, dropdowns, and popovers.
 *
 * Why capture-phase on `window` instead of bubble-phase `document.addEventListener`:
 * 1. `BottomSheet` stops `pointerdown` propagation on its dialog element so taps inside
 *    a sheet never dismiss an ancestor popover; any menu rendered inside a `BottomSheet`
 *    (AI panel's "…", composer's "+", chat picker, `HighlightToolbar`, `ReaderContextMenu`)
 *    never receives bubble-phase `document` events.
 * 2. Dismissing on `touchstart`/`pointerdown` alone lets trailing `touchend`/`pointerup`/
 *    `mousedown`/`mouseup`/`click` events penetrate straight through to underlying controls
 *    (closing the `BottomSheet` scrim, focusing the composer, clicking Send, or opening a
 *    word card). Arming a self-cleaning one-shot swallow absorbs the rest of that single
 *    press and disarms immediately on `click` or on the next press after release.
 *
 * Listeners stay detached whenever no layer is open and no swallow is active, keeping
 * scrolling and 120 Hz page turns completely untouched.
 */

export interface OutsideDismissLayer {
  /** Return true when `target` is inside this layer and must not dismiss it. */
  contains(target: EventTarget | null): boolean;
  /** Called once when an outside press dismisses this layer. */
  onDismiss(): void;
}

export const SWALLOW_DOWN_TIMEOUT_MS = 1500;
export const SWALLOW_UP_TIMEOUT_MS = 120;

export function isNodeInside(
  container: { contains(node: Node | null): boolean } | null,
  target: EventTarget | null,
): boolean {
  if (!container || !target) return false;
  if (typeof Node !== "undefined" && !(target instanceof Node)) return false;
  return container.contains(target as Node);
}

interface DismissEventLike {
  readonly type: string;
  readonly target: EventTarget | null;
  readonly cancelable?: boolean;
  readonly pointerType?: string;
  readonly button?: number;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation?(): void;
}

interface SwallowState {
  phase: "down" | "up";
  timer: ReturnType<typeof setTimeout> | null;
}

export interface OutsideDismissEnv {
  addListener(type: string, listener: (event: DismissEventLike) => void, options?: boolean | AddEventListenerOptions): void;
  removeListener(type: string, listener: (event: DismissEventLike) => void, options?: boolean | AddEventListenerOptions): void;
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(id: ReturnType<typeof setTimeout>): void;
  isIframeFocused(): boolean;
}

export interface OutsideDismissController {
  push(layer: OutsideDismissLayer): () => void;
  hasLayers(): boolean;
  dismissTop(): boolean;
  isSwallowing(): boolean;
  reset(): void;
}

function consumeEvent(event: DismissEventLike): void {
  event.stopImmediatePropagation?.();
  event.stopPropagation();
  if (event.cancelable !== false) event.preventDefault();
}

export function createOutsideDismissController(env: OutsideDismissEnv): OutsideDismissController {
  const layers: OutsideDismissLayer[] = [];
  let swallow: SwallowState | null = null;
  let baseListening = false;
  let swallowListening = false;

  const clearSwallowTimer = () => {
    if (swallow?.timer != null) {
      env.clearTimeout(swallow.timer);
      swallow.timer = null;
    }
  };

  const syncListeners = () => {
    const needBase = layers.length > 0 || swallow !== null;
    const needSwallow = swallow !== null;

    if (needBase && !baseListening) {
      baseListening = true;
      env.addListener("touchstart", handlePressStart, { capture: true, passive: false });
      env.addListener("pointerdown", handlePressStart, true);
      env.addListener("blur", handleWindowBlur);
    } else if (!needBase && baseListening) {
      baseListening = false;
      env.removeListener("touchstart", handlePressStart, { capture: true, passive: false });
      env.removeListener("pointerdown", handlePressStart, true);
      env.removeListener("blur", handleWindowBlur);
    }

    if (needSwallow && !swallowListening) {
      swallowListening = true;
      env.addListener("touchmove", handleSwallowMove, { capture: true, passive: false });
      env.addListener("pointermove", handleSwallowMove, true);
      env.addListener("touchend", handleSwallowEnd, true);
      env.addListener("touchcancel", handleSwallowEnd, true);
      env.addListener("pointerup", handleSwallowEnd, true);
      env.addListener("pointercancel", handleSwallowEnd, true);
      env.addListener("mousedown", handleSwallowTrailing, true);
      env.addListener("mouseup", handleSwallowTrailing, true);
      env.addListener("dblclick", handleSwallowTrailing, true);
      env.addListener("contextmenu", handleSwallowTrailing, true);
      env.addListener("click", handleSwallowClick, true);
    } else if (!needSwallow && swallowListening) {
      swallowListening = false;
      env.removeListener("touchmove", handleSwallowMove, { capture: true, passive: false });
      env.removeListener("pointermove", handleSwallowMove, true);
      env.removeListener("touchend", handleSwallowEnd, true);
      env.removeListener("touchcancel", handleSwallowEnd, true);
      env.removeListener("pointerup", handleSwallowEnd, true);
      env.removeListener("pointercancel", handleSwallowEnd, true);
      env.removeListener("mousedown", handleSwallowTrailing, true);
      env.removeListener("mouseup", handleSwallowTrailing, true);
      env.removeListener("dblclick", handleSwallowTrailing, true);
      env.removeListener("contextmenu", handleSwallowTrailing, true);
      env.removeListener("click", handleSwallowClick, true);
    }
  };

  const disarmSwallow = () => {
    if (!swallow) return;
    clearSwallowTimer();
    swallow = null;
    syncListeners();
  };

  const armSwallow = () => {
    clearSwallowTimer();
    swallow = {
      phase: "down",
      timer: env.setTimeout(disarmSwallow, SWALLOW_DOWN_TIMEOUT_MS),
    };
    syncListeners();
  };

  function handlePressStart(event: DismissEventLike): void {
    if (swallow) {
      if (swallow.phase === "up") {
        // The dismissed press already lifted: this is a brand-new tap.
        disarmSwallow();
      } else {
        // Companion pointerdown after touchstart (or vice versa), or another touch while
        // the dismissed press is still held down.
        consumeEvent(event);
        return;
      }
    }

    const top = layers[layers.length - 1];
    if (!top) return;
    if (top.contains(event.target)) return;

    consumeEvent(event);
    armSwallow();
    top.onDismiss();
  }

  function handleSwallowMove(event: DismissEventLike): void {
    if (!swallow || swallow.phase !== "down") return;
    consumeEvent(event);
  }

  function handleSwallowEnd(event: DismissEventLike): void {
    if (!swallow) return;
    consumeEvent(event);
    if (swallow.phase === "down") {
      swallow.phase = "up";
      clearSwallowTimer();
      swallow.timer = env.setTimeout(disarmSwallow, SWALLOW_UP_TIMEOUT_MS);
    }
  }

  function handleSwallowTrailing(event: DismissEventLike): void {
    if (!swallow) return;
    consumeEvent(event);
  }

  function handleSwallowClick(event: DismissEventLike): void {
    if (!swallow) return;
    consumeEvent(event);
    disarmSwallow();
  }

  function handleWindowBlur(): void {
    const top = layers[layers.length - 1];
    if (!top || !env.isIframeFocused()) return;
    top.onDismiss();
  }

  return {
    push(layer: OutsideDismissLayer): () => void {
      layers.push(layer);
      syncListeners();
      return () => {
        const index = layers.lastIndexOf(layer);
        if (index === -1) return;
        layers.splice(index, 1);
        syncListeners();
      };
    },
    hasLayers(): boolean {
      return layers.length > 0;
    },
    dismissTop(): boolean {
      const top = layers[layers.length - 1];
      if (!top) return false;
      top.onDismiss();
      return true;
    },
    isSwallowing(): boolean {
      return swallow !== null;
    },
    reset(): void {
      layers.length = 0;
      disarmSwallow();
      syncListeners();
    },
  };
}

function createBrowserEnv(): OutsideDismissEnv {
  return {
    addListener(type, listener, options) {
      if (typeof window === "undefined") return;
      window.addEventListener(type, listener as EventListener, options);
    },
    removeListener(type, listener, options) {
      if (typeof window === "undefined") return;
      window.removeEventListener(type, listener as EventListener, options);
    },
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
    isIframeFocused: () =>
      typeof document !== "undefined" && document.activeElement?.tagName === "IFRAME",
  };
}

const sharedController = createOutsideDismissController(createBrowserEnv());

/** Push a layer onto the outside-dismiss stack. Returns the unregister call. */
export function pushOutsideDismissLayer(layer: OutsideDismissLayer): () => void {
  return sharedController.push(layer);
}

/** True when at least one floating menu or popover is awaiting outside dismissal. */
export function hasOutsideDismissLayer(): boolean {
  return sharedController.hasLayers();
}

/** Dismiss the topmost open menu/popover (used by embedded chapter iframes on desktop). */
export function dismissTopOutsideLayer(): boolean {
  return sharedController.dismissTop();
}

/**
 * Dismiss an open floating menu/popover on any press outside it, swallowing that
 * single press so it never penetrates to sheets, buttons, inputs, or book text behind it.
 */
export function useOutsideDismiss({
  open,
  contains,
  onDismiss,
}: {
  open: boolean;
  contains: (target: EventTarget | null) => boolean;
  onDismiss: () => void;
}): void {
  const containsRef = useRef(contains);
  const onDismissRef = useRef(onDismiss);
  useLayoutEffect(() => {
    containsRef.current = contains;
    onDismissRef.current = onDismiss;
  });

  useEffect(() => {
    if (!open) return;
    return pushOutsideDismissLayer({
      contains: (target) => containsRef.current(target),
      onDismiss: () => onDismissRef.current(),
    });
  }, [open]);
}

export default {
  push: pushOutsideDismissLayer,
  isNodeInside,
};
