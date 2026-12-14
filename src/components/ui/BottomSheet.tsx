import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { pushKeyLayer } from "../layer-stack";
import { focusFirstElement, trapTabKey } from "../focus-trap";
import { COMPOSITOR_CURVES, COMPOSITOR_TIMING, prefersReducedMotion } from "../motion";
import { presencePortal } from "../presence";
import {
  HALF_FRACTION,
  resolveSheetRelease,
  sheetDetentZone,
  sheetRecedeProgress,
  shouldDismissSheetOnScrimEvent,
  shouldShowSheetCloseShield,
  type SheetDetent,
} from "./bottom-sheet-drag";
import { triggerHaptic } from "../../services/haptics";
import { useCoarsePointer } from "../../hooks/useCoarsePointer";
import { runCompositorSpring, type CompositorSpring } from "../compositor-spring";
import { setSheetRecede, SheetHostContext } from "./sheet-recede";

interface BottomSheetProps {
  open: boolean;
  onClose: () => void;
  /** Heading above the option list. Omitted entirely when the caller has no good title text — see `Select`. */
  title?: string;
  /** Second, muted line under the title. */
  description?: string;
  /**
   * Off for a caller that already traps focus on its own root — the learning
   * card does, on the wrapper it puts `tabIndex={-1}` on. Two traps over one
   * dialog is not twice as safe: this one listens on `document` in the capture
   * phase, so it would eat the Escape the caller's own listener is waiting for,
   * and Tab would be answered by whichever trap ran first.
   */
  manageFocus?: boolean;
  /**
   * Off when the children own their scrolling. The default single scroll
   * region is right for a list of options; a card with its own sticky header
   * and internal panes needs the height handed to it instead.
   */
  scroll?: boolean;
  /**
   * Two heights instead of "as tall as the content": about half the screen and
   * nearly all of it. The grabber drags between them, and below half closes.
   * For panels that are a place to work (the reader's assistant, contents,
   * notes) rather than a list to pick one thing from.
   */
  detents?: boolean;
  /** Where a detented sheet opens. */
  initialDetent?: SheetDetent;
  /**
   * Render where it is declared instead of portaling to `document.body`. The
   * reader sets its theme as CSS variables on its own shell, and a sheet
   * portaled past that shell would wear the app's colours over the book's.
   * When the screen provides a `SheetHostContext` box (the reader does), the
   * sheet goes there: still inside the shell, but outside the page that
   * recedes behind it.
   */
  inline?: boolean;
  /**
   * Stay mounted (hidden) while closed, so whatever the children hold — a
   * scroll position, search results, a half-typed question — is still there
   * the next time the sheet opens.
   */
  keepMounted?: boolean;
  /** The dialog element itself, for callers that layer their own Escape handling against it. */
  sheetRef?: (node: HTMLDivElement | null) => void;
  children: ReactNode;
}


/**
 * A sheet that rises from the bottom edge: the touch presentation for pickers
 * that are a dropdown (`OptionMenu`) under a mouse — see `Select` — and for
 * anything else that is a floating box on a desktop and has nowhere to float
 * on a phone. Scrim + sheet, portaled to `document.body` the same way every
 * other dialog in the app is (`ConfirmDialog`, `DensityHelpDialog`): there is
 * no shared portal-root component to route through, just
 * `createPortal(..., document.body)` called at the point of use.
 *
 * Everything a sheet looks like — the scrim, the corner radius, the grabber,
 * the height ceiling, the layer it sits on, how it moves — lives here and only
 * here. What callers genuinely differ on (focus, scrolling, one height or two,
 * where it mounts) are props rather than a second copy of this file: sheets
 * that disagree about their own geometry are sheets a reader can tell apart,
 * which is the one thing they must never be.
 */
export default function BottomSheet({
  open,
  onClose,
  title,
  description,
  manageFocus = true,
  scroll = true,
  detents = false,
  initialDetent = "half",
  inline = false,
  keepMounted = false,
  sheetRef: sheetRefProp,
  children,
}: BottomSheetProps) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const descriptionId = useId();
  const host = useContext(SheetHostContext);
  const coarsePointer = useCoarsePointer();

  // `present`: in the DOM and visible (open, or still falling away).
  // `raised`: at its resting place rather than below the edge. The two are
  // split so the sheet can mount below the edge and rise on the next frame,
  // and fall below the edge before it unmounts.
  const [present, setPresent] = useState(open);
  const [raised, setRaised] = useState(false);
  const [detent, setDetent] = useState<SheetDetent>(initialDetent);
  // On coarse pointers, a press that started on the close shield outlives the
  // exit timer until its `click` lands (or a short cap), so a late finger-up
  // cannot fall through to the page underneath.
  const [shieldHolding, setShieldHolding] = useState(false);
  const shieldReleaseTimerRef = useRef<number | null>(null);
  const scrimPressStartedInsideRef = useRef(false);
  const clearShieldTimer = () => {
    if (shieldReleaseTimerRef.current !== null) {
      window.clearTimeout(shieldReleaseTimerRef.current);
      shieldReleaseTimerRef.current = null;
    }
  };
  const scheduleShieldRelease = (delayMs: number) => {
    clearShieldTimer();
    shieldReleaseTimerRef.current = window.setTimeout(() => {
      shieldReleaseTimerRef.current = null;
      setShieldHolding(false);
    }, delayMs);
  };
  // The stop the sheet is at or settling to (ahead of `detent` while a settle
  // toward a lower stop is still running).
  const detentRef = useRef<SheetDetent>(initialDetent);
  // The live drag, kept out of React so a pointermove re-renders nothing: where
  // the finger started and how far it has come (px, down positive), and how
  // much of the sheet showed when it started so a drag never jumps. While a
  // finger is down the sheet is `height` tall (the tallest it can get, for a
  // detented sheet) and only its `translateY` follows the finger.
  const dragRef = useRef<SheetDrag | null>(null);
  const settleRef = useRef<CompositorSpring | null>(null);
  const dragDetentZoneRef = useRef<SheetDetent | null>(null);

  useEffect(() => {
    scrimPressStartedInsideRef.current = false;
    if (open) {
      clearShieldTimer();
      setShieldHolding(false);
      setPresent(true);
      setDetent(initialDetent);
      detentRef.current = initialDetent;
      // A drag that closed a kept-mounted sheet left its tall drag height inline.
      sheetRef.current?.style.removeProperty("height");
      if (prefersReducedMotion()) {
        setRaised(true);
        return;
      }
      let innerFrame = 0;
      const outerFrame = requestAnimationFrame(() => {
        innerFrame = requestAnimationFrame(() => setRaised(true));
      });
      return () => {
        cancelAnimationFrame(outerFrame);
        cancelAnimationFrame(innerFrame);
      };
    }
    setRaised(false);
    dragRef.current = null;
    if (prefersReducedMotion()) {
      setPresent(false);
      return;
    }
    const timer = window.setTimeout(() => setPresent(false), COMPOSITOR_TIMING.sheetExitMs);
    return () => window.clearTimeout(timer);
  }, [open, initialDetent]);

  // Capture the trigger on open and hand focus back to it on close, the same
  // shape as ReaderExportDialog's openerRef — a cleanup function fires on both
  // unmount and on the next run of this effect, which for a boolean dependency
  // means exactly "when `open` goes back to false".
  useEffect(() => {
    if (!open || !manageFocus) return;
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    focusFirstElement(sheetRef.current);
    return () => openerRef.current?.focus();
  }, [open, manageFocus]);

  useEffect(() => {
    if (!open || !manageFocus) return;
    // A layer of its own (layer-stack.ts), like OptionMenu: Escape dismisses
    // the sheet and goes no further; Tab stays inside it.
    return pushKeyLayer({
      onEscape: onClose,
      onTab: (event) => trapTabKey(event, sheetRef.current),
    });
  }, [open, onClose, manageFocus]);

  // A detented sheet is a place to work, and the page behind it steps back
  // (`.motion-recede`): by how far the sheet has risen. At rest React reports
  // the stop; while a finger drags, the pointer handlers report it directly.
  // Pickers (no detents) leave the page where it is.
  const recede = !detents || !present ? null : { progress: !raised ? 0 : sheetRecedeProgress(detent) };
  const [recedeOwner] = useState(() => ({}));
  const recedeProgress = recede?.progress;
  useLayoutEffect(() => {
    if (recedeProgress === undefined) return;
    setSheetRecede(recedeOwner, { progress: recedeProgress, dragging: false });
  }, [recedeOwner, recedeProgress]);
  useEffect(() => () => {
    settleRef.current?.stop();
    settleRef.current = null;
    clearShieldTimer();
  }, []);
  const receding = recede !== null;
  useEffect(() => {
    if (!receding) return;
    return () => setSheetRecede(recedeOwner, null);
  }, [recedeOwner, receding]);

  if (!present && !keepMounted && !shieldHolding) return null;

  const visible = open || present;

  /** Puts the sheet back under React's styles: its stop's height, no drag offset. */
  const clearDragStyle = (el: HTMLElement, transitionProperty: string) => {
    el.style.height = "";
    el.style.transform = "translate3d(0, 0px, 0)";
    el.style.transitionProperty = transitionProperty;
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const el = sheetRef.current;
    if (!open || !el || (event.pointerType === "mouse" && event.button !== 0)) return;
    // A finger landing mid-settle catches the sheet where it is drawn.
    const settle = settleRef.current;
    settleRef.current = null;
    settle?.stop();
    const scrimRect = scrimRef.current?.getBoundingClientRect();
    const container = scrimRect?.height ?? window.innerHeight;
    const scrimBottom = scrimRect?.bottom ?? window.innerHeight;
    const rect = el.getBoundingClientRect();
    const startHeight = Math.max(0, scrimBottom - rect.top);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // A pointer the browser no longer tracks; the drag still works while
      // the finger stays on the handle.
    }
    dragDetentZoneRef.current = detents ? sheetDetentZone(startHeight, container) : null;
    // The tallest the drag can make it, laid out once now; the finger then
    // moves only `translateY` (no layout per frame).
    const height = detents ? Math.max(startHeight, container - FULL_TOP_GAP) : rect.height;
    const restTransition = settle && dragRef.current ? dragRef.current.restTransition : el.style.transitionProperty;
    el.style.transitionProperty = "none";
    if (detents) el.style.height = `${height}px`;
    el.style.transform = `translate3d(0, ${height - startHeight}px, 0)`;
    dragRef.current = {
      startY: event.clientY,
      startHeight,
      container,
      height,
      dy: 0,
      lastY: event.clientY,
      lastT: event.timeStamp,
      velocity: 0,
      restTransition,
      active: true,
    };
  };
  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const el = sheetRef.current;
    if (!drag?.active || !el) return;
    const dt = Math.max(1, event.timeStamp - drag.lastT);
    drag.dy = event.clientY - drag.startY;
    drag.velocity = (event.clientY - drag.lastY) / dt;
    drag.lastY = event.clientY;
    drag.lastT = event.timeStamp;
    const geometry = sheetDragGeometry(drag, detents);
    const visible = geometry.height - geometry.shift;
    el.style.transform = `translate3d(0, ${drag.height - visible}px, 0)`;
    if (detents) {
      const nextZone = sheetDetentZone(visible, drag.container);
      if (dragDetentZoneRef.current !== null && nextZone !== dragDetentZoneRef.current) {
        dragDetentZoneRef.current = nextZone;
        triggerHaptic("select");
      }
      setSheetRecede(recedeOwner, {
        progress: sheetRecedeProgress(detentRef.current, { startHeight: drag.startHeight, visibleHeight: visible }),
        dragging: true,
      });
    }
  };
  const handlePointerEnd = () => {
    const drag = dragRef.current;
    const el = sheetRef.current;
    if (!drag?.active || !el) return;
    drag.active = false;
    const startDetent = detentRef.current;
    const outcome = resolveSheetRelease({
      detents,
      detent: startDetent,
      startHeight: drag.startHeight,
      dy: drag.dy,
      velocity: drag.velocity,
      containerHeight: drag.container,
    });
    const lastZone = dragDetentZoneRef.current;
    dragDetentZoneRef.current = null;
    const geometry = sheetDragGeometry(drag, detents);
    const visible = geometry.height - geometry.shift;
    if (outcome === "close") {
      // The sheet's own exit takes it from here, from where the finger left it.
      dragRef.current = null;
      el.style.transitionProperty = drag.restTransition;
      if (detents) setSheetRecede(recedeOwner, { progress: 0, dragging: false });
      onClose();
      return;
    }
    if (detents && outcome !== startDetent && lastZone === startDetent) triggerHaptic("select");
    detentRef.current = outcome;
    if (detents) setSheetRecede(recedeOwner, { progress: sheetRecedeProgress(outcome), dragging: false });

    // Settle on the phone spring from the release speed, on the compositor.
    // Growing (or staying): take the stop's height now and spring up from
    // where the finger left the top edge. Shrinking: keep the tall box until
    // the top edge has landed, then take the stop's height in one frame.
    const halfHeight = drag.container * HALF_FRACTION;
    const shrinking = detents && outcome === "half" && visible > halfHeight;
    let fromY: number;
    let toY: number;
    if (shrinking) {
      fromY = drag.height - visible;
      toY = drag.height - halfHeight;
    } else {
      flushSync(() => setDetent(outcome));
      el.style.height = "";
      // Where the top edge rests at the new stop: its box now, less the drag offset still applied.
      const restTop = el.getBoundingClientRect().top - (drag.height - visible);
      const scrimBottom = scrimRef.current?.getBoundingClientRect().bottom ?? window.innerHeight;
      fromY = Math.max(0, scrimBottom - visible - restTop);
      toY = 0;
    }
    const travel = toY - fromY;
    const settle = runCompositorSpring({
      tracks: [{ el, frame: (p) => ({ transform: `translate3d(0, ${Math.round((fromY + travel * p) * 100) / 100}px, 0)` }) }],
      from: 0,
      to: 1,
      // px/ms down → spring units per second along this travel.
      velocity: Math.abs(travel) > 0.5 ? (drag.velocity * 1000) / travel : 0,
      onFinish: () => {
        settleRef.current = null;
        if (shrinking) flushSync(() => setDetent(outcome));
        clearDragStyle(el, drag.restTransition);
        if (dragRef.current === drag) dragRef.current = null;
      },
    });
    settleRef.current = settle.running() ? settle : null;
  };

  const closing = !open && present;
  const showCloseShield = shouldShowSheetCloseShield({ coarsePointer, closing, shieldHolding });
  const heightClass = detents
    ? detent === "full" ? "h-[calc(100%-var(--spacing-safe-top)-12px)]" : "h-[55%]"
    : "max-h-[85vh]";
  const scrimStyle = visible
    ? {
        backfaceVisibility: "hidden" as const,
        transitionDuration: `${open ? COMPOSITOR_TIMING.scrimEnterMs : COMPOSITOR_TIMING.scrimExitMs}ms`,
        transitionTimingFunction: COMPOSITOR_CURVES.linear,
      }
    : undefined;
  // While dragging, the pointer handlers own `height`, `transform` and
  // `transitionProperty` inline (see `dragRef`); at rest these are the values.
  const sheetStyle = {
    transform: `translate3d(0, ${raised ? "0px" : "100%"}, 0)`,
    backfaceVisibility: "hidden" as const,
    transitionProperty: "transform",
    transitionDuration: `${open ? COMPOSITOR_TIMING.sheetEnterMs : COMPOSITOR_TIMING.sheetExitMs}ms`,
    transitionTimingFunction: open ? COMPOSITOR_CURVES.enter : COMPOSITOR_CURVES.exit,
  };

  const sheet = (
    <div
      ref={scrimRef}
      inert={closing}
      style={scrimStyle}
      className={visible
        ? `fixed inset-0 z-(--layer-popover) bg-overlay transition-opacity motion-reduce:transition-none ${closing ? "pointer-events-none" : ""} ${coarsePointer && open ? "cursor-pointer" : ""} ${raised ? "opacity-100" : "opacity-0"}`
        : "hidden"}
      onPointerDown={(event) => {
        if (!open) return;
        const onScrim = event.target === event.currentTarget;
        if (coarsePointer) {
          scrimPressStartedInsideRef.current = !onScrim;
          return;
        }
        if (shouldDismissSheetOnScrimEvent({
          phase: "pointerdown",
          coarsePointer,
          open,
          onScrim,
          startedInsideSheet: false,
        })) {
          onClose();
        }
      }}
      onPointerCancel={() => {
        scrimPressStartedInsideRef.current = false;
      }}
      onClick={(event) => {
        if (!coarsePointer || !open) return;
        const startedInsideSheet = scrimPressStartedInsideRef.current;
        scrimPressStartedInsideRef.current = false;
        if (shouldDismissSheetOnScrimEvent({
          phase: "click",
          coarsePointer,
          open,
          onScrim: event.target === event.currentTarget,
          startedInsideSheet,
        })) {
          event.stopPropagation();
          event.preventDefault();
          onClose();
        }
      }}
    >
      <div
        ref={(node) => {
          sheetRef.current = node;
          sheetRefProp?.(node);
        }}
        // A kept-mounted sheet that is closed is not a dialog: other layers
        // look for `[role="dialog"][aria-modal="true"]` to decide whether
        // something sits above them (ReaderSettings' Escape, for one).
        role={visible ? "dialog" : undefined}
        aria-modal={visible || undefined}
        aria-labelledby={title ? titleId : undefined}
        aria-describedby={description ? descriptionId : undefined}
        data-sheet-detent={detents ? detent : undefined}
        // Stops a tap inside the sheet from reading as an outside click to an
        // ancestor popover it happens to be portaled past (e.g. ReaderSettings) —
        // the same defensive stopPropagation OptionMenu uses for the same reason,
        // now on `pointerdown` to match what those ancestors listen for.
        onPointerDown={(event) => {
          event.stopPropagation();
          if (coarsePointer) scrimPressStartedInsideRef.current = true;
        }}
        style={sheetStyle}
        className={`absolute inset-x-0 bottom-0 flex ${heightClass} flex-col rounded-t-[20px] bg-bg-surface shadow-context motion-reduce:transition-none${
          scroll ? "" : " overflow-hidden pb-[calc(var(--spacing-safe-bottom)+8px)]"
        }`}
      >
        {/* The handle: grabber plus title, a strip tall enough to catch a
            thumb. `touch-none` so the browser hands the vertical drag to us
            instead of scrolling the page behind the sheet. */}
        <div
          data-sheet-handle
          className="shrink-0 cursor-grab touch-none select-none pt-2 active:cursor-grabbing"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
        >
          <div className="mx-auto h-1 w-[38px] rounded-full bg-border" aria-hidden="true" />
          {title ? (
            <h2 id={titleId} className="px-[18px] pb-1 pt-2 text-subhead font-semibold tracking-[-0.2px] text-text-primary">
              {title}
            </h2>
          ) : (
            <div className="h-2" aria-hidden="true" />
          )}
        </div>
        {description && (
          <p id={descriptionId} className="shrink-0 px-[18px] pb-2.5 text-body leading-[1.6] text-text-muted">
            {description}
          </p>
        )}
        <div
          className={
            scroll
              ? "min-h-0 overflow-y-auto overscroll-contain pb-[calc(var(--spacing-safe-bottom)+8px)]"
              : "flex min-h-0 flex-1 flex-col"
          }
        >
          {children}
        </div>
      </div>
    </div>
  );

  const closeShield = showCloseShield ? (
    <div
      aria-hidden="true"
      data-sheet-close-shield=""
      className="fixed inset-0 z-(--layer-popover) cursor-pointer touch-none"
      onTouchStart={(event) => event.stopPropagation()}
      onTouchEnd={(event) => event.stopPropagation()}
      onPointerDown={(event) => {
        event.stopPropagation();
        event.preventDefault();
        setShieldHolding(true);
        scheduleShieldRelease(400);
      }}
      onPointerUp={(event) => {
        event.stopPropagation();
        event.preventDefault();
        scheduleShieldRelease(80);
      }}
      onPointerCancel={(event) => {
        event.stopPropagation();
        event.preventDefault();
        scheduleShieldRelease(0);
      }}
      onClick={(event) => {
        event.stopPropagation();
        event.preventDefault();
        clearShieldTimer();
        setShieldHolding(false);
      }}
    />
  ) : null;

  const content = closeShield ? (
    <>
      {sheet}
      {closeShield}
    </>
  ) : sheet;

  if (!inline) return createPortal(content, document.body);
  return host ? presencePortal(content, host) : content;
}

/**
 * The sheet's size under the finger: its height (detented sheets grow and
 * shrink between their stops) and how far it has slid down past the lowest
 * one. A sheet without detents keeps its height, so `height` is where it
 * started.
 */
function sheetDragGeometry(
  drag: { startHeight: number; container: number; dy: number },
  detents: boolean,
): { height: number; shift: number } {
  if (!detents) return { height: drag.startHeight, shift: Math.max(0, drag.dy) };
  const half = drag.container * HALF_FRACTION;
  const target = Math.min(drag.container - FULL_TOP_GAP, drag.startHeight - drag.dy);
  const height = Math.max(Math.min(half, drag.startHeight), target);
  return { height, shift: Math.max(0, height - target) };
}

/** What the tall stop leaves uncovered at the top, on top of the safe area. */
const FULL_TOP_GAP = 12;

interface SheetDrag {
  readonly startY: number;
  /** How much of the sheet showed above the bottom edge when the finger landed. */
  readonly startHeight: number;
  readonly container: number;
  /** The sheet's inline height for the drag (the tallest a detented drag can reach). */
  readonly height: number;
  dy: number;
  lastY: number;
  lastT: number;
  /** px/ms, down positive. */
  velocity: number;
  /** React's `transitionProperty`, put back when the drag and its settle end. */
  readonly restTransition: string;
  /** False once the finger has lifted (a settle may still be running). */
  active: boolean;
}
