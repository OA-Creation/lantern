import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

/**
 * Gesture constants for the narrow-screen Home drawer.
 *
 * These are readest's tuned values, taken through `docs/roadmap/archive/readest-comparison.md` §5
 * and recorded in the table in `docs/impls/archive/mobile-home-drawer.md` — they were not invented
 * here. They were tuned against each other, so moving one alone changes the feel more than
 * the number suggests.
 */
export const DRAWER_EDGE_ZONE_PX = 20;
export const DRAWER_VERTICAL_LOCK_PX = 8;
export const DRAWER_DIRECTION_DOMINANCE = 1.5;
export const DRAWER_POSITION_THRESHOLD = 0.5;
export const DRAWER_FLICK_VELOCITY_PX_PER_MS = 0.5;
/** Only for after the finger leaves; there is no transition during a drag. */
export const DRAWER_SETTLE_MS = 200;

/**
 * The table gives a dominance ratio but no minimum horizontal travel, and one
 * jittery pixel already beats a ratio when vertical movement is zero. The
 * vertical lock distance doubles as horizontal slop so a tap or a hesitant
 * press never nudges the drawer.
 */
export const DRAWER_HORIZONTAL_CLAIM_PX = DRAWER_VERTICAL_LOCK_PX;

/**
 * Release velocity is measured over the last samples inside this window, not
 * across the whole gesture. A drag that crawls for a second and then flicks is
 * a flick; averaging from first touch to release would read it as a crawl.
 */
export const DRAWER_VELOCITY_WINDOW_MS = 100;

/**
 * If the pointer has stayed still for longer than this before lifting, release
 * velocity decays to zero so pausing mid-drag never triggers a phantom flick.
 */
export const DRAWER_VELOCITY_STALE_MS = 80;

/** Everything the gesture needs from a pointer or touch event, and nothing more. */
export interface DrawerPointerInput {
  pointerId: number;
  clientX: number;
  clientY: number;
}

export interface DrawerPointerDownOptions {
  /** Allow starting outside the left edge strip (e.g. full-stage swipe or mid-flight catch). */
  readonly allowAnywhere?: boolean;
}

export type DrawerGesturePhase = "idle" | "candidate" | "dragging" | "rejected";

export interface DrawerGestureState {
  /** 0 = closed, 1 = fully open. Clamped. */
  fraction: number;
  /** The settled target. During a drag this still reports where it settled last. */
  open: boolean;
  /** True while the finger owns the position — the spring runs only when false. */
  dragging: boolean;
  /** Horizontal release velocity in px/ms (non-zero on gesture release, 0 otherwise). */
  velocity: number;
}

export interface DrawerGestureConfig {
  /** Drawer travel in px, read once per drag. The hook never measures the DOM itself. */
  width: () => number;
  /** Injectable clock, so tests do not need real timers. */
  now?: () => number;
  initialOpen?: boolean;
}

const clampFraction = (value: number) => (value < 0 ? 0 : value > 1 ? 1 : value);

/**
 * The decision half of the drawer: pointer samples in, an open fraction out.
 * It never touches the DOM and never renders, which is what lets it be tested
 * without a browser.
 */
export class DrawerGestureController {
  /** Live position. Readable at any moment without a re-render. */
  readonly fractionRef: { current: number };

  private width: () => number;
  private clock: () => number;
  private openState: boolean;
  private dragging = false;

  private phase: DrawerGesturePhase = "idle";
  private activePointer: number | null = null;
  private startX = 0;
  private startY = 0;
  private anchorX = 0;
  private baseFraction = 0;
  private travel = 1;
  private samples: { x: number; t: number }[] = [];
  private lastMoveTime = 0;
  private lastMovedX = 0;
  private lastVelocity = 0;
  private interruptedMidFlight = false;

  private frameListeners = new Set<(state: DrawerGestureState) => void>();
  private settledListeners = new Set<() => void>();

  constructor(config: DrawerGestureConfig) {
    this.width = config.width;
    this.clock = config.now ?? (() => performance.now());
    this.openState = config.initialOpen ?? false;
    this.fractionRef = { current: this.openState ? 1 : 0 };
  }

  /** Lets a re-rendered component hand over fresh closures without a new controller. */
  configure(config: Pick<DrawerGestureConfig, "width" | "now">) {
    this.width = config.width;
    if (config.now) this.clock = config.now;
  }

  readonly getState = (): DrawerGestureState => ({
    fraction: this.fractionRef.current,
    open: this.openState,
    dragging: this.dragging,
    velocity: this.lastVelocity,
  });

  readonly getPhase = (): DrawerGesturePhase => this.phase;

  readonly isOpen = (): boolean => this.openState;

  /** Fires on every position change, including each pointermove. Not for React state. */
  readonly subscribe = (listener: (state: DrawerGestureState) => void): (() => void) => {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  };

  /** Fires only when the settled open/closed state actually flips — at most once per gesture. */
  readonly subscribeSettled = (listener: () => void): (() => void) => {
    this.settledListeners.add(listener);
    return () => {
      this.settledListeners.delete(listener);
    };
  };

  /**
   * Catch a mid-flight spring animation at its exact rendered fraction before
   * feeding the interrupting `pointerDown`. The next drag continues seamlessly
   * from `liveFraction` with zero jump.
   */
  readonly interruptAt = (liveFraction: number): void => {
    const clamped = clampFraction(liveFraction);
    this.fractionRef.current = clamped;
    this.interruptedMidFlight = clamped > 0 && clamped < 1;
  };

  /** For the avatar button, the scrim, and Esc. Abandons any drag in flight. */
  readonly setOpen = (open: boolean): void => {
    this.reset();
    this.settle(open, 0);
  };

  /**
   * Returns true when the pointer is worth following. False means the gesture is
   * none of the drawer's business — do not capture it and do not preventDefault,
   * or the shelf stops scrolling. A true here is still not a claim: the drawer
   * only starts moving once `pointerMove` clears the direction lock.
   */
  readonly pointerDown = (event: DrawerPointerInput, options?: DrawerPointerDownOptions): boolean => {
    if (this.activePointer !== null) return false;
    // Opening is edge-only by default; callers can opt into full-stage swipes
    // outside horizontal scrollers, and a mid-flight animation can always be caught.
    if (!this.openState && !this.interruptedMidFlight && !options?.allowAnywhere && event.clientX >= DRAWER_EDGE_ZONE_PX) {
      return false;
    }

    const now = this.clock();
    this.phase = "candidate";
    this.activePointer = event.pointerId;
    this.startX = event.clientX;
    this.startY = event.clientY;
    this.anchorX = event.clientX;
    this.baseFraction = this.interruptedMidFlight ? this.fractionRef.current : (this.openState ? 1 : 0);
    this.lastMoveTime = now;
    this.lastMovedX = event.clientX;
    this.lastVelocity = 0;
    this.samples = [{ x: event.clientX, t: now }];
    return true;
  };

  readonly pointerMove = (event: DrawerPointerInput): void => {
    if (event.pointerId !== this.activePointer || this.phase === "rejected") return;
    this.pushSample(event.clientX);

    const dx = event.clientX - this.startX;
    const dy = event.clientY - this.startY;

    if (this.phase === "candidate") {
      // The direction lock is one-way and permanent. Someone scrolling the
      // shelf drifts sideways all the time; if the drawer could still claim
      // the gesture afterwards, a flick down the page would open it.
      if (Math.abs(dy) > DRAWER_VERTICAL_LOCK_PX) {
        this.phase = "rejected";
        return;
      }
      if (Math.abs(dx) < DRAWER_HORIZONTAL_CLAIM_PX) return;
      if (Math.abs(dx) < Math.abs(dy) * DRAWER_DIRECTION_DOMINANCE) return;
      // At a resting boundary, ignore gestures moving further past the wall so
      // a leftward swipe on closed Home or rightward drag on open Desk stays inert.
      if ((this.baseFraction <= 0 && dx < 0) || (this.baseFraction >= 1 && dx > 0)) {
        this.phase = "rejected";
        return;
      }
      this.phase = "dragging";
      this.dragging = true;
      this.interruptedMidFlight = false;
      this.travel = Math.max(1, this.width());
      // Compensate for the horizontal claim slop so the drawer glides out from
      // 0px without snapping forward 8px on the first frame.
      const slop = Math.min(Math.abs(dx), DRAWER_HORIZONTAL_CLAIM_PX);
      this.anchorX = this.startX + Math.sign(dx) * slop;
      const effectiveDx = event.clientX - this.anchorX;
      this.write(clampFraction(this.baseFraction + effectiveDx / this.travel), true);
      return;
    }

    const effectiveDx = event.clientX - this.anchorX;
    this.write(clampFraction(this.baseFraction + effectiveDx / this.travel));
  };

  readonly pointerUp = (event: DrawerPointerInput): void => {
    if (event.pointerId !== this.activePointer) return;
    if (this.phase !== "dragging") {
      const wasMidFlight = this.interruptedMidFlight;
      const liveFraction = this.fractionRef.current;
      this.reset();
      if (wasMidFlight) {
        this.settle(liveFraction >= DRAWER_POSITION_THRESHOLD, 0);
      }
      return;
    }
    const now = this.clock();
    const velocity = this.recentVelocity(now, event.clientX);
    const target = this.settleTarget(velocity);
    this.reset();
    this.settle(target, velocity);
  };

  /**
   * `pointercancel` and a lost capture both mean the gesture was taken away
   * mid-flight. Settling by position — never by velocity, which is meaningless
   * once the system has intervened — is what keeps the drawer off half-open.
   */
  readonly pointerCancel = (event: DrawerPointerInput): void => {
    if (event.pointerId !== this.activePointer) return;
    const wasDragging = this.phase === "dragging" || this.interruptedMidFlight;
    const fraction = this.fractionRef.current;
    this.reset();
    if (wasDragging) this.settle(fraction >= DRAWER_POSITION_THRESHOLD, 0);
  };

  /**
   * Velocity beats position. Without it, a fast flick from the edge that only
   * travelled 30% of the way falls back closed, which reads as the drawer
   * ignoring the gesture rather than as a threshold being missed.
   */
  private settleTarget(velocity: number): boolean {
    if (Math.abs(velocity) >= DRAWER_FLICK_VELOCITY_PX_PER_MS) return velocity > 0;
    return this.fractionRef.current >= DRAWER_POSITION_THRESHOLD;
  }

  private recentVelocity(now: number, releaseX: number): number {
    if (Math.abs(releaseX - this.lastMovedX) >= 0.5) {
      this.pushSampleAt(releaseX, now);
    }
    // Finger held still past the stale window before lifting: decay to zero so
    // an earlier fast sweep cannot launch the drawer after the user paused.
    if (now - this.lastMoveTime > DRAWER_VELOCITY_STALE_MS) return 0;
    const last = this.samples[this.samples.length - 1];
    if (!last || this.samples.length < 2) return 0;
    const cutoff = now - DRAWER_VELOCITY_WINDOW_MS;
    let first = this.samples[this.samples.length - 2];
    for (let i = this.samples.length - 2; i >= 0; i--) {
      if (this.samples[i].t < cutoff) break;
      first = this.samples[i];
    }
    const elapsed = Math.max(now, last.t) - first.t;
    if (elapsed <= 0) return 0;
    return (last.x - first.x) / elapsed;
  }

  private pushSample(x: number) {
    this.pushSampleAt(x, this.clock());
  }

  private pushSampleAt(x: number, t: number) {
    this.samples.push({ x, t });
    if (Math.abs(x - this.lastMovedX) >= 0.5) {
      this.lastMoveTime = t;
      this.lastMovedX = x;
    }
    while (this.samples.length > 2 && this.samples[1].t < t - DRAWER_VELOCITY_WINDOW_MS) {
      this.samples.shift();
    }
  }

  private write(fraction: number, forceEmit = false) {
    if (!forceEmit && fraction === this.fractionRef.current) return;
    this.fractionRef.current = fraction;
    this.lastVelocity = 0;
    this.emit();
  }

  private settle(open: boolean, velocity: number) {
    const flipped = open !== this.openState;
    this.openState = open;
    this.dragging = false;
    this.lastVelocity = velocity;
    this.fractionRef.current = open ? 1 : 0;
    this.emit();
    if (flipped) for (const listener of this.settledListeners) listener();
  }

  private reset() {
    this.phase = "idle";
    this.activePointer = null;
    this.interruptedMidFlight = false;
    this.samples = [];
  }

  private emit() {
    const state = this.getState();
    for (const listener of this.frameListeners) listener(state);
  }
}

/**
 * Owns the drawer's open/closed decision and its live position.
 *
 * Only `open` is React state; it changes at most once per gesture. The position
 * during a drag arrives through `fractionRef` and `subscribe`, which a
 * re-render per pointermove would otherwise pay for in dropped frames on a
 * phone — write the transform and the scrim opacity from the subscription.
 */
export function useDrawerGesture(config: DrawerGestureConfig) {
  const [controller] = useState(() => new DrawerGestureController(config));
  useEffect(() => {
    controller.configure(config);
  });

  const open = useSyncExternalStore(controller.subscribeSettled, controller.isOpen, controller.isOpen);

  return useMemo(
    () => ({
      open,
      fractionRef: controller.fractionRef,
      subscribe: controller.subscribe,
      getState: controller.getState,
      getPhase: controller.getPhase,
      interruptAt: controller.interruptAt,
      setOpen: controller.setOpen,
      /** Returns false when the drawer wants nothing to do with this pointer — leave it alone. */
      onPointerDown: controller.pointerDown,
      onPointerMove: controller.pointerMove,
      onPointerUp: controller.pointerUp,
      onPointerCancel: controller.pointerCancel,
      onLostPointerCapture: controller.pointerCancel,
    }),
    [controller, open],
  );
}
