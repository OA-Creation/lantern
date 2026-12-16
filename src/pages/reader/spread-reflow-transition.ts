import {
  animateCompositor,
  cancelCompositorAnimation,
  motionDuration,
  motionEasing,
} from "../../components/motion.ts";

export type SpreadTransitionState = "idle" | "preparing" | "animating" | "reduced";
export type SpreadTransitionDirection = "opening" | "closing";
export type SpreadTransitionKind = "2-to-1" | "1-to-2" | "reflow";
export type SpreadTransitionSide = "left" | "right";

export interface SpreadTransitionPlan {
  side: SpreadTransitionSide;
  direction: SpreadTransitionDirection;
  kind: SpreadTransitionKind;
  mode: "full" | "reduced";
  durationMs: number;
  easing: string;
}

export interface ReflowSnapshotLayout {
  width: number;
  height: number;
  margin: number;
  gap: number;
  columnWidth: number;
}

export interface PaginatorReflowSnapshot {
  liveDoc: Document;
  overlayerEl: Element | null;
  layout: ReflowSnapshotLayout;
  effectiveColumnWidth: number;
  expandedSize: number;
  scrollOffset: number;
  vertical: boolean;
  rtl: boolean;
  singleImage: boolean;
  background: string;
  containerRect: { left: number; top: number; width: number; height: number } | null;
  cssText: string;
  fallbackLinks: Array<{ href: string; media: string }>;
}

export interface SnapshotHost {
  shadowRoot: ShadowRoot | null;
  renderer?: {
    captureReflowSnapshot?: () => PaginatorReflowSnapshot | null;
  } | null;
}

export interface PageBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

const SETTLE_WAIT_CAP_MS = 80;
const FINISH_GRACE_MS = 120;
const SPREAD_SHIFT_PX = 22;
const REFLOW_SHIFT_PX = 12;

/**
 * Only desktop wide screens (`!isNarrow && hasWindow`) run the spread-reflow
 * crossfade when the right card opens or closes its slot. iPhone/iPad
 * (`hasWindow === false`), narrow viewports, and pointer-driven drag resizes
 * keep their existing paths untouched.
 */
export function shouldRunSpreadReflowTransition(opts: {
  isNarrow: boolean;
  hasWindow: boolean;
  previousSlot: number;
  nextSlot: number;
  draggedByUser: boolean;
}): boolean {
  return !opts.isNarrow
    && opts.hasWindow
    && !opts.draggedByUser
    && opts.previousSlot !== opts.nextSlot;
}

export function classifySpreadTransition(opts: {
  side?: SpreadTransitionSide;
  previousSlot: number;
  nextSlot: number;
  beforeColumns: number;
  afterColumns: number;
  reducedMotion: boolean;
}): SpreadTransitionPlan {
  const side: SpreadTransitionSide = opts.side ?? "right";
  const direction: SpreadTransitionDirection = opts.nextSlot > opts.previousSlot ? "opening" : "closing";
  const kind: SpreadTransitionKind = opts.beforeColumns === 2 && opts.afterColumns === 1
    ? "2-to-1"
    : opts.beforeColumns === 1 && opts.afterColumns === 2
      ? "1-to-2"
      : "reflow";
  if (opts.reducedMotion) {
    return {
      side,
      direction,
      kind,
      mode: "reduced",
      durationMs: motionDuration("instant"),
      easing: "linear",
    };
  }
  return {
    side,
    direction,
    kind,
    mode: "full",
    durationMs: motionDuration("fast"),
    easing: motionEasing("spring-smooth"),
  };
}

/**
 * Computes the outgoing page's exact box inside `bodyRow` before React shrunk
 * or expanded `<main>` for the new left/right slot widths.
 *
 * Inside `<foliate-paginator>`, `#container` is horizontally centred in `#top`
 * with exact integer width `layout.width`. When the right slot changes, `<main>`
 * keeps its left edge and changes width by `rightDelta`; when the left slot
 * changes, `<main>` shifts right by `leftDelta` as well.
 */
export function computeOldPageBox(opts: {
  rowRect: { left: number; top: number };
  mainRect: { left: number; width: number };
  containerRect: { top: number } | null;
  layout: { width: number; height: number; margin: number };
  previousSlot: number;
  nextSlot: number;
  side?: SpreadTransitionSide;
  leftDelta?: number;
  rightDelta?: number;
}): PageBox {
  const side = opts.side ?? "right";
  const slotDelta = opts.nextSlot - opts.previousSlot;
  const leftDelta = opts.leftDelta ?? (side === "left" ? slotDelta : 0);
  const rightDelta = opts.rightDelta ?? (side === "right" ? slotDelta : 0);
  const oldMainWidth = Math.max(opts.layout.width, opts.mainRect.width + leftDelta + rightDelta);
  const oldMainLeft = (opts.mainRect.left - opts.rowRect.left) - leftDelta;
  const left = Math.round(oldMainLeft + (oldMainWidth - opts.layout.width) / 2);
  const top = opts.containerRect
    ? Math.round(opts.containerRect.top - opts.rowRect.top)
    : Math.round(opts.layout.margin);
  return {
    left,
    top,
    width: Math.round(opts.layout.width),
    height: Math.round(opts.layout.height),
  };
}

/** Pure GPU-compositor keyframes (`transform` + `opacity` only) for leaving & arriving layers. */
export function buildSpreadTransitionKeyframes(plan: Omit<SpreadTransitionPlan, "side"> & { side?: SpreadTransitionSide }): {
  leaving: Keyframe[];
  arriving: Keyframe[];
} {
  if (plan.mode === "reduced") {
    return {
      leaving: [],
      arriving: [{ opacity: 0.35 }, { opacity: 1 }],
    };
  }
  const shift = plan.kind === "reflow" ? REFLOW_SHIFT_PX : SPREAD_SHIFT_PX;
  const sideSign = plan.side === "left" ? -1 : 1;
  const leavingDx = (plan.direction === "opening" ? -shift : shift) * sideSign;
  const arrivingDx = (plan.direction === "opening"
    ? Math.round(shift * 0.75)
    : -Math.round(shift * 0.75)) * sideSign;
  return {
    leaving: [
      { opacity: 1, transform: "translate3d(0px, 0px, 0) scale(1)", offset: 0 },
      { opacity: 0, transform: `translate3d(${leavingDx}px, 0px, 0) scale(0.988)`, offset: 0.48 },
      { opacity: 0, transform: `translate3d(${leavingDx}px, 0px, 0) scale(0.988)`, offset: 1 },
    ],
    arriving: [
      { opacity: 0, transform: `translate3d(${arrivingDx}px, 0px, 0) scale(0.992)`, offset: 0 },
      { opacity: 0, transform: `translate3d(${arrivingDx}px, 0px, 0) scale(0.992)`, offset: 0.16 },
      { opacity: 1, transform: "translate3d(0px, 0px, 0) scale(1)", offset: 0.92 },
      { opacity: 1, transform: "translate3d(0px, 0px, 0) scale(1)", offset: 1 },
    ],
  };
}

function setImportantStyles(el: HTMLElement, styles: Record<string, string>): void {
  for (const [prop, val] of Object.entries(styles)) {
    el.style.setProperty(prop, val, "important");
  }
}

function copyAttributes(source: Element, target: Element): void {
  for (const attr of Array.from(source.attributes)) {
    try {
      target.setAttribute(attr.name, attr.value);
    } catch { /* ignore invalid attribute names */ }
  }
}

function mountReflowSnapshotOverlay(
  bodyRow: HTMLElement,
  snapshot: PaginatorReflowSnapshot,
  box: PageBox,
): { overlay: HTMLDivElement; remove: () => void } | null {
  if (snapshot.vertical || snapshot.rtl || box.width <= 0 || box.height <= 0) return null;
  const doc = bodyRow.ownerDocument;
  const overlay = doc.createElement("div");
  overlay.setAttribute("aria-hidden", "true");
  overlay.dataset.spreadReflowSnapshot = "1";
  overlay.inert = true;
  Object.assign(overlay.style, {
    position: "absolute",
    inset: "0",
    overflow: "hidden",
    pointerEvents: "none",
    zIndex: "20",
    willChange: "transform, opacity",
  });

  const clip = doc.createElement("div");
  Object.assign(clip.style, {
    position: "absolute",
    left: `${box.left}px`,
    top: `${box.top}px`,
    width: `${box.width}px`,
    height: `${box.height}px`,
    overflow: "hidden",
    pointerEvents: "none",
  });

  const size = snapshot.layout.width;
  const expandedSize = Math.max(size, snapshot.expandedSize);
  const track = doc.createElement("div");
  Object.assign(track.style, {
    position: "relative",
    width: `${expandedSize + size * 2}px`,
    height: "100%",
    transform: `translate3d(${-Math.round(snapshot.scrollOffset)}px, 0px, 0)`,
  });

  const iframe = doc.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-same-origin");
  iframe.setAttribute("scrolling", "no");
  iframe.setAttribute("tabindex", "-1");
  iframe.setAttribute("aria-hidden", "true");
  Object.assign(iframe.style, {
    position: "absolute",
    top: "0",
    left: `${size}px`,
    width: `${expandedSize}px`,
    height: "100%",
    border: "0",
    overflow: "hidden",
    pointerEvents: "none",
    background: "transparent",
  });

  track.appendChild(iframe);
  if (snapshot.overlayerEl && snapshot.overlayerEl.childNodes.length > 0) {
    const overlayerClone = snapshot.overlayerEl.cloneNode(true) as HTMLElement;
    overlayerClone.setAttribute("aria-hidden", "true");
    Object.assign(overlayerClone.style, {
      position: "absolute",
      top: "0",
      left: `${size}px`,
      width: `${expandedSize}px`,
      height: "100%",
      margin: "0",
      pointerEvents: "none",
    });
    track.appendChild(overlayerClone);
  }

  clip.appendChild(track);
  overlay.appendChild(clip);
  bodyRow.appendChild(overlay);

  const snapDoc = iframe.contentDocument;
  if (!snapDoc?.documentElement || !snapDoc.body || !snapshot.liveDoc.body) {
    overlay.remove();
    return null;
  }

  copyAttributes(snapshot.liveDoc.documentElement, snapDoc.documentElement);
  const head = snapDoc.head ?? snapDoc.documentElement.insertBefore(snapDoc.createElement("head"), snapDoc.body);

  for (const linkInfo of snapshot.fallbackLinks) {
    const link = snapDoc.createElement("link");
    link.rel = "stylesheet";
    link.href = linkInfo.href;
    if (linkInfo.media) link.media = linkInfo.media;
    head.appendChild(link);
  }
  if (snapshot.cssText) {
    const styleEl = snapDoc.createElement("style");
    styleEl.textContent = snapshot.cssText;
    head.appendChild(styleEl);
  }
  const transparentStyle = snapDoc.createElement("style");
  transparentStyle.textContent = "html, body { background: transparent !important; background-color: transparent !important; }";
  head.appendChild(transparentStyle);

  copyAttributes(snapshot.liveDoc.body, snapDoc.body);
  const frag = snapDoc.createDocumentFragment();
  for (const child of Array.from(snapshot.liveDoc.body.childNodes)) {
    if (child.nodeType === 1 && String((child as Element).localName || (child as Element).tagName || "").toLowerCase() === "script") {
      continue;
    }
    frag.appendChild(
      typeof snapDoc.importNode === "function"
        ? snapDoc.importNode(child, true)
        : child.cloneNode(true),
    );
  }
  snapDoc.body.replaceChildren(frag);

  const { width, height, gap } = snapshot.layout;
  setImportantStyles(snapDoc.documentElement, {
    "box-sizing": "border-box",
    "column-width": `${snapshot.effectiveColumnWidth}px`,
    "column-gap": `${gap}px`,
    "column-fill": "auto",
    width: `${width}px`,
    height: `${height}px`,
    padding: `0 ${gap / 2}px`,
    overflow: "hidden",
    "overflow-wrap": "break-word",
    position: "static",
    border: "0",
    margin: "0",
    "max-height": "none",
    "max-width": "none",
    "min-height": "none",
    "min-width": "none",
    "-webkit-line-box-contain": "block glyphs replaced",
  });
  setImportantStyles(snapDoc.body, {
    "max-height": "none",
    "max-width": "none",
    margin: "0",
  });
  snapDoc.documentElement.scrollLeft = 0;
  snapDoc.documentElement.scrollTop = 0;

  return {
    overlay,
    remove: () => overlay.remove(),
  };
}

export interface StartSpreadTransitionOptions {
  host: SnapshotHost | null;
  viewer: HTMLElement | null;
  bodyRow: HTMLElement | null;
  mainEl: HTMLElement | null;
  side?: SpreadTransitionSide;
  previousSlot: number;
  nextSlot: number;
  leftDelta?: number;
  rightDelta?: number;
  beforeColumns: number;
  afterColumns: number;
  reducedMotion: boolean;
  flushReflow: () => Promise<void> | void;
}

export interface SpreadReflowController {
  getState: () => SpreadTransitionState;
  start: (options: StartSpreadTransitionOptions) => void;
  cancel: () => void;
}

function captureFromHost(host: SnapshotHost | null): PaginatorReflowSnapshot | null {
  const fromRenderer = host?.renderer?.captureReflowSnapshot?.();
  if (fromRenderer) return fromRenderer;
  const paginator = host?.shadowRoot?.querySelector("foliate-paginator") as
    | { captureReflowSnapshot?: () => PaginatorReflowSnapshot | null }
    | null;
  return paginator?.captureReflowSnapshot?.() ?? null;
}

/**
 * Coordinates the desktop right-panel spread reflow transition:
 *   idle -> preparing (snapshot covers old layout while live view reflows once
 *           and restores its CFI anchor) -> animating (GPU transform + opacity
 *           crossfade synced with the panel slide) -> idle.
 *
 * Under `prefers-reduced-motion: reduce`, skips snapshot capture and spatial
 * motion and performs a short linear opacity fade (`--motion-instant`, 100ms).
 */
export function createSpreadReflowController(): SpreadReflowController {
  let state: SpreadTransitionState = "idle";
  let token = 0;
  let activeCleanup: (() => void) | null = null;

  const cancel = () => {
    token += 1;
    const fn = activeCleanup;
    activeCleanup = null;
    fn?.();
    state = "idle";
  };

  const start = (options: StartSpreadTransitionOptions) => {
    cancel();
    const myToken = ++token;
    const {
      host,
      viewer,
      bodyRow,
      mainEl,
      side = "right",
      previousSlot,
      nextSlot,
      leftDelta,
      rightDelta,
      beforeColumns,
      afterColumns,
      reducedMotion,
      flushReflow,
    } = options;

    const plan = classifySpreadTransition({
      side,
      previousSlot,
      nextSlot,
      beforeColumns,
      afterColumns,
      reducedMotion,
    });
    const keyframes = buildSpreadTransitionKeyframes(plan);

    let mountedOverlay: { overlay: HTMLDivElement; remove: () => void } | null = null;
    let rafId = 0;
    let settleTimer = 0;
    let finishTimer = 0;
    let leavingAnim: Animation | null = null;
    let cleaned = false;

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (rafId) {
        globalThis.cancelAnimationFrame?.(rafId);
        rafId = 0;
      }
      if (settleTimer) {
        globalThis.clearTimeout(settleTimer);
        settleTimer = 0;
      }
      if (finishTimer) {
        globalThis.clearTimeout(finishTimer);
        finishTimer = 0;
      }
      if (leavingAnim) {
        void leavingAnim.finished.catch(() => undefined);
        leavingAnim.cancel();
        leavingAnim = null;
      }
      cancelCompositorAnimation(viewer);
      if (viewer) viewer.style.opacity = "";
      mountedOverlay?.remove();
      mountedOverlay = null;
      if (bodyRow) delete bodyRow.dataset.spreadTransition;
      if (activeCleanup === cleanup) activeCleanup = null;
      if (token === myToken) state = "idle";
    };
    activeCleanup = cleanup;

    if (bodyRow) {
      bodyRow.dataset.spreadTransition = plan.mode === "reduced" ? "reduced" : plan.kind;
    }

    if (plan.mode === "full" && bodyRow && mainEl) {
      const snapshot = captureFromHost(host);
      if (snapshot) {
        const box = computeOldPageBox({
          rowRect: bodyRow.getBoundingClientRect(),
          mainRect: mainEl.getBoundingClientRect(),
          containerRect: snapshot.containerRect,
          layout: snapshot.layout,
          side,
          previousSlot,
          nextSlot,
          leftDelta,
          rightDelta,
        });
        mountedOverlay = mountReflowSnapshotOverlay(bodyRow, snapshot, box);
      }
    }

    state = plan.mode === "reduced" ? "reduced" : "preparing";
    if (viewer && plan.mode === "full") viewer.style.opacity = "0";

    const beginCrossfade = () => {
      if (token !== myToken || cleaned) return;
      state = plan.mode === "reduced" ? "reduced" : "animating";
      if (viewer) viewer.style.opacity = "";

      const animations: Promise<unknown>[] = [];
      if (mountedOverlay && keyframes.leaving.length > 0 && typeof mountedOverlay.overlay.animate === "function") {
        leavingAnim = mountedOverlay.overlay.animate(keyframes.leaving, {
          duration: plan.durationMs,
          easing: plan.easing,
          fill: "forwards",
        });
        animations.push(leavingAnim.finished.catch(() => undefined));
      }
      const arrivingAnim = animateCompositor(viewer, keyframes.arriving, {
        durationMs: plan.durationMs,
        easing: plan.easing,
        fill: "backwards",
      });
      if (arrivingAnim) {
        animations.push(arrivingAnim.finished.catch(() => undefined));
      }

      if (animations.length === 0) {
        cleanup();
        return;
      }

      finishTimer = globalThis.setTimeout(cleanup, plan.durationMs + FINISH_GRACE_MS) as unknown as number;
      void Promise.all(animations).then(cleanup);
    };

    const schedulePlay = () => {
      if (token !== myToken || cleaned) return;
      if (typeof globalThis.requestAnimationFrame === "function") {
        rafId = globalThis.requestAnimationFrame(() => {
          rafId = 0;
          beginCrossfade();
        });
      } else {
        beginCrossfade();
      }
    };

    let reflowPromise: Promise<void>;
    try {
      reflowPromise = Promise.resolve(flushReflow());
    } catch {
      reflowPromise = Promise.resolve();
    }

    let settled = false;
    const onSettled = () => {
      if (settled) return;
      settled = true;
      if (settleTimer) {
        globalThis.clearTimeout(settleTimer);
        settleTimer = 0;
      }
      schedulePlay();
    };
    settleTimer = globalThis.setTimeout(onSettled, SETTLE_WAIT_CAP_MS) as unknown as number;
    void reflowPromise.then(onSettled, onSettled);
  };

  return {
    getState: () => state,
    start,
    cancel,
  };
}
