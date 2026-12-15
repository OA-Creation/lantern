/**
 * 120Hz mobile swipe & critically-damped spring engine shared by `PhoneDrawer`
 * and `SettingsModal`'s phone navigation stack.
 *
 * Pure state/math core (plus a tiny reference-counted `data-drawer-dragging`
 * compositor isolation guard) so every gesture branch, slop compensation,
 * velocity decay, mid-flight catch, and frame-delta spring step is directly
 * unit-testable without a browser.
 */

import { SPRING_TOKENS } from "./motion.ts";

/** Snappy critically-damped angular frequency (rad/s) for 120Hz phone settles. */
export const PHONE_SPRING_OMEGA = SPRING_TOKENS.snappyOmega;
/** Maximum integration step per frame (s) so a GC stall never teleports a layer. */
export const PHONE_SPRING_MAX_DT_SEC = SPRING_TOKENS.maxDtSec;
export const PHONE_SPRING_POS_EPS = SPRING_TOKENS.positionEps;
export const PHONE_SPRING_VEL_EPS = SPRING_TOKENS.velocityEps;
const PHONE_SPRING_MAX_VEL = SPRING_TOKENS.maxVelocity;

export interface AnalyticalSpringState {
  /** Normalized progress in `[0, 1]`. */
  readonly position: number;
  /** Instantaneous velocity in units/second (`fraction/s`). */
  readonly velocity: number;
  /** True once position and velocity reach rest or firm target contact. */
  readonly settled: boolean;
}

const clampUnit = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/**
 * Exact closed-form analytical critically-damped harmonic oscillator (`ζ = 1`)
 * integrated by real rAF frame delta `dtSec`:
 *   d0 = position - target
 *   c2 = v0 + ω₀ * d0
 *   x(dt) = target + e^(-ω₀*dt) * (d0 + c2 * dt)
 *   v(dt) = e^(-ω₀*dt) * (v0 - ω₀ * c2 * dt)
 *
 * Frame-rate independent across 60/90/120Hz, immune to `performance.now()` vs
 * rAF timestamp skew, and preserves exact release momentum without overshoot.
 */
export function stepAnalyticalSpring(
  position: number,
  target: number,
  velocityPerSec: number,
  dtSec: number,
  omega: number = PHONE_SPRING_OMEGA,
): AnalyticalSpringState {
  const goal = clampUnit(target);
  const start = clampUnit(position);
  const dt = Math.max(0, Math.min(PHONE_SPRING_MAX_DT_SEC, Number.isFinite(dtSec) ? dtSec : 0));
  const v0 = Math.max(
    -PHONE_SPRING_MAX_VEL,
    Math.min(PHONE_SPRING_MAX_VEL, Number.isFinite(velocityPerSec) ? velocityPerSec : 0),
  );
  const d0 = start - goal;

  if (Math.abs(d0) <= PHONE_SPRING_POS_EPS && Math.abs(v0) <= PHONE_SPRING_VEL_EPS) {
    return { position: goal, velocity: 0, settled: true };
  }
  if (dt === 0) {
    return { position: start, velocity: v0, settled: false };
  }

  const decay = Math.exp(-omega * dt);
  const c2 = v0 + omega * d0;
  const rawPos = goal + decay * (d0 + c2 * dt);
  const nextVel = decay * (v0 - omega * c2 * dt);

  const hitTargetBound =
    (goal === 1 && rawPos >= 1 - PHONE_SPRING_POS_EPS && nextVel >= 0) ||
    (goal === 0 && rawPos <= PHONE_SPRING_POS_EPS && nextVel <= 0);
  const nearRest =
    Math.abs(rawPos - goal) <= PHONE_SPRING_POS_EPS &&
    Math.abs(nextVel) <= PHONE_SPRING_VEL_EPS;

  if (hitTargetBound || nearRest) {
    return { position: goal, velocity: 0, settled: true };
  }
  return {
    position: clampUnit(rawPos),
    velocity: nextVel,
    settled: false,
  };
}

/** Unified horizontal swipe direction-lock state machine phases. */
export type SwipeAxisPhase = "IDLE" | "PENDING" | "HORIZONTAL" | "VERTICAL";

export const SWIPE_SLOP_PX = 8;
export const SWIPE_VERTICAL_DOMINANCE = 1.15;
export const SWIPE_HORIZONTAL_DOMINANCE = 1.2;
export const SWIPE_STAGE_HORIZONTAL_DOMINANCE = 1.25;
export const SWIPE_VELOCITY_STALE_MS = 70;
export const SWIPE_VELOCITY_TAU_SEC = 0.025;
export const SWIPE_FLICK_VELOCITY_PX_PER_SEC = 480;
export const SWIPE_POSITION_THRESHOLD = 0.45;
/** Generous left-edge touch strip for thumb reach on phones with cases. */
export const SETTINGS_BACK_EDGE_ZONE_PX = 36;

export const SWIPE_IGNORE_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [role="slider"], [aria-roledescription="sortable"], [data-horizontal-scroll], [data-no-drawer-swipe]';

export interface SwipePointInput {
  readonly id: number;
  readonly x: number;
  readonly y: number;
}

export interface SwipeBeginOptions {
  readonly baseFraction: number;
  readonly horizontalDominance?: number;
  readonly allowBothDirections?: boolean;
  readonly rightOnly?: boolean;
}

export interface SwipeMoveResult {
  readonly phase: SwipeAxisPhase;
  readonly fraction: number;
  readonly changed: boolean;
}

export interface SwipeEndResult {
  readonly wasHorizontal: boolean;
  readonly wasInterruptedCatch: boolean;
  readonly fraction: number;
  /** Settled normalized target (`0` or `1`). */
  readonly target: 0 | 1;
  /** Release finger velocity in `px/s` (0 when paused > 70ms or cancelled). */
  readonly velocityPxPerSec: number;
}

export interface HorizontalSwipeConfig {
  readonly width: () => number;
  readonly now?: () => number;
  readonly slopPx?: number;
  readonly positionThreshold?: number;
  readonly flickVelocityPxPerSec?: number;
}

/**
 * Unified 120Hz horizontal touch/pointer gesture state machine:
 * `IDLE -> PENDING -> HORIZONTAL | VERTICAL`.
 *
 * - Passive/non-blocking in `PENDING`; locks `VERTICAL` immediately when
 *   `|dy| >= slop && |dy| > |dx| * 1.15` so native iOS momentum scroll pays
 *   zero JS overhead.
 * - Evaluates `HORIZONTAL` dominance (`|dx| >= slop && |dx| > |dy| * ratio`)
 *   before vertical rejection so a fast 120Hz diagonal thumb sweep with
 *   `(dx=22, dy=9)` locks `HORIZONTAL` instead of being falsely killed.
 * - Compensates initial slop (`originX = input.x`) for a 0.0px first-frame glide.
 * - Tracks exponentially-weighted finger velocity (`px/s`) that decays to 0
 *   when the finger pauses > 70ms before release.
 * - Supports mid-flight spring catch (`allowBothDirections: true`) at the exact
 *   live `translate3d` fraction with zero jump.
 */
export class HorizontalSwipeController {
  private width: () => number;
  private clock: () => number;
  private readonly slopPx: number;
  private readonly positionThreshold: number;
  private readonly flickVelocityPxPerSec: number;

  private phase: SwipeAxisPhase = "IDLE";
  private activeId: number | null = null;
  private startX = 0;
  private startY = 0;
  private originX = 0;
  private baseFraction = 0;
  private liveFraction = 0;
  private travel = 1;
  private horizontalDominance = SWIPE_HORIZONTAL_DOMINANCE;
  private allowBothDirections = false;
  private rightOnly = false;
  private interruptedCatch = false;

  private lastX = 0;
  private lastSampleTime = 0;
  private lastMovedX = 0;
  private lastMoveTime = 0;
  private velocityPxPerSec = 0;
  private hasVelocitySample = false;

  constructor(config: HorizontalSwipeConfig) {
    this.width = config.width;
    this.clock = config.now ?? (() => performance.now());
    this.slopPx = config.slopPx ?? SWIPE_SLOP_PX;
    this.positionThreshold = config.positionThreshold ?? SWIPE_POSITION_THRESHOLD;
    this.flickVelocityPxPerSec = config.flickVelocityPxPerSec ?? SWIPE_FLICK_VELOCITY_PX_PER_SEC;
  }

  configure(config: Pick<HorizontalSwipeConfig, "width" | "now">): void {
    this.width = config.width;
    if (config.now) this.clock = config.now;
  }

  getPhase(): SwipeAxisPhase {
    return this.phase;
  }

  getActiveId(): number | null {
    return this.activeId;
  }

  getFraction(): number {
    return this.liveFraction;
  }

  begin(input: SwipePointInput, options: SwipeBeginOptions): boolean {
    if (this.activeId !== null) return false;
    const now = this.clock();
    this.phase = "PENDING";
    this.activeId = input.id;
    this.startX = input.x;
    this.startY = input.y;
    this.originX = input.x;
    this.baseFraction = clampUnit(options.baseFraction);
    this.liveFraction = this.baseFraction;
    this.travel = Math.max(1, this.width());
    this.horizontalDominance = options.horizontalDominance ?? SWIPE_HORIZONTAL_DOMINANCE;
    this.allowBothDirections = Boolean(options.allowBothDirections);
    this.rightOnly = Boolean(options.rightOnly);
    this.interruptedCatch = this.allowBothDirections && this.baseFraction > 0 && this.baseFraction < 1;

    this.lastX = input.x;
    this.lastSampleTime = now;
    this.lastMovedX = input.x;
    this.lastMoveTime = now;
    this.velocityPxPerSec = 0;
    this.hasVelocitySample = false;
    return true;
  }

  move(input: SwipePointInput): SwipeMoveResult {
    if (input.id !== this.activeId || this.phase === "IDLE" || this.phase === "VERTICAL") {
      return { phase: this.phase, fraction: this.liveFraction, changed: false };
    }

    const now = this.clock();

    if (this.phase === "PENDING") {
      const dx = input.x - this.startX;
      const dy = input.y - this.startY;
      const absDx = Math.abs(dx);
      const absDy = Math.abs(dy);

      if (absDx >= this.slopPx && absDx > absDy * this.horizontalDominance) {
        const invalidDirection =
          (this.rightOnly && !this.allowBothDirections && dx <= 0) ||
          (!this.allowBothDirections && ((this.baseFraction <= 0 && dx < 0) || (this.baseFraction >= 1 && dx > 0)));
        if (invalidDirection) {
          this.phase = "VERTICAL";
          return { phase: "VERTICAL", fraction: this.liveFraction, changed: false };
        }
        // Compensate initial slop for a 0.0px first-frame jump.
        this.phase = "HORIZONTAL";
        this.originX = input.x;
        this.travel = Math.max(1, this.width());
        this.lastX = input.x;
        this.lastSampleTime = now;
        this.lastMovedX = input.x;
        this.lastMoveTime = now;
        this.velocityPxPerSec = 0;
        this.hasVelocitySample = false;
        this.liveFraction = this.baseFraction;
        return { phase: "HORIZONTAL", fraction: this.liveFraction, changed: true };
      }

      if (absDy >= this.slopPx && absDy > absDx * SWIPE_VERTICAL_DOMINANCE) {
        this.phase = "VERTICAL";
        return { phase: "VERTICAL", fraction: this.liveFraction, changed: false };
      }

      if (Math.hypot(dx, dy) >= this.slopPx * 2.5) {
        this.phase = "VERTICAL";
        return { phase: "VERTICAL", fraction: this.liveFraction, changed: false };
      }

      return { phase: "PENDING", fraction: this.liveFraction, changed: false };
    }

    // HORIZONTAL: exponentially-weighted velocity tracking in px/s.
    const dtMs = now - this.lastSampleTime;
    if (dtMs > 0) {
      const dtSec = dtMs / 1000;
      const instantVel = (input.x - this.lastX) / dtSec;
      const alpha = 1 - Math.exp(-dtSec / SWIPE_VELOCITY_TAU_SEC);
      this.velocityPxPerSec = this.hasVelocitySample
        ? this.velocityPxPerSec + alpha * (instantVel - this.velocityPxPerSec)
        : instantVel;
      this.hasVelocitySample = true;
      this.lastX = input.x;
      this.lastSampleTime = now;
    }
    if (Math.abs(input.x - this.lastMovedX) >= 0.5) {
      this.lastMovedX = input.x;
      this.lastMoveTime = now;
    }

    const nextFraction = clampUnit(this.baseFraction + (input.x - this.originX) / this.travel);
    const changed = nextFraction !== this.liveFraction;
    this.liveFraction = nextFraction;
    return { phase: "HORIZONTAL", fraction: this.liveFraction, changed };
  }

  end(input: SwipePointInput): SwipeEndResult | null {
    if (input.id !== this.activeId) return null;
    const now = this.clock();
    const wasHorizontal = this.phase === "HORIZONTAL";
    const wasInterruptedCatch = this.interruptedCatch;

    if (wasHorizontal) {
      if (Math.abs(input.x - this.lastMovedX) >= 0.5) {
        const dtMs = now - this.lastSampleTime;
        if (dtMs > 0) {
          const dtSec = dtMs / 1000;
          const instantVel = (input.x - this.lastX) / dtSec;
          const alpha = 1 - Math.exp(-dtSec / SWIPE_VELOCITY_TAU_SEC);
          this.velocityPxPerSec = this.hasVelocitySample
            ? this.velocityPxPerSec + alpha * (instantVel - this.velocityPxPerSec)
            : instantVel;
          this.hasVelocitySample = true;
        }
        this.lastMovedX = input.x;
        this.lastMoveTime = now;
      }
      this.liveFraction = clampUnit(this.baseFraction + (input.x - this.originX) / this.travel);
    }

    const stale = now - this.lastMoveTime > SWIPE_VELOCITY_STALE_MS;
    const velocityPxPerSec = wasHorizontal && !stale ? this.velocityPxPerSec : 0;
    const fraction = this.liveFraction;

    let target: 0 | 1;
    if (this.rightOnly) {
      if (velocityPxPerSec >= this.flickVelocityPxPerSec) target = 1;
      else if (velocityPxPerSec <= -this.flickVelocityPxPerSec) target = 0;
      else target = fraction >= this.positionThreshold ? 1 : 0;
    } else if (Math.abs(velocityPxPerSec) >= this.flickVelocityPxPerSec) {
      target = velocityPxPerSec > 0 ? 1 : 0;
    } else {
      target = fraction >= this.positionThreshold ? 1 : 0;
    }

    this.reset();
    return { wasHorizontal, wasInterruptedCatch, fraction, target, velocityPxPerSec };
  }

  cancel(id?: number): SwipeEndResult | null {
    if (this.activeId === null) return null;
    if (id !== undefined && id !== this.activeId) return null;
    const wasHorizontal = this.phase === "HORIZONTAL";
    const wasInterruptedCatch = this.interruptedCatch;
    const fraction = this.liveFraction;
    const target: 0 | 1 = fraction >= this.positionThreshold ? 1 : 0;
    this.reset();
    return { wasHorizontal, wasInterruptedCatch, fraction, target, velocityPxPerSec: 0 };
  }

  reset(): void {
    this.phase = "IDLE";
    this.activeId = null;
    this.interruptedCatch = false;
    this.velocityPxPerSec = 0;
    this.hasVelocitySample = false;
  }
}

/**
 * Checks once at gesture start whether `target` sits inside a horizontally
 * scrollable strip (such as `ShelfChips`) so stage swipes never steal scrolls.
 */
export function hasHorizontalScrollAncestor(target: Element, stopAt: Element | null): boolean {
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
 * Checks once at gesture start whether `target` owns its own pointer/touch
 * interaction (inputs, sliders, sortable drag handles, horizontal strips).
 */
export function isSwipeIgnoredTarget(target: Element, stopAt: Element | null): boolean {
  if (target.closest(SWIPE_IGNORE_SELECTOR)) return true;
  return hasHorizontalScrollAncestor(target, stopAt);
}

// ── Reference-Counted Drag-Time Background Compositor Isolation ───────────

let drawerDraggingCount = 0;

/**
 * Marks `:root[data-drawer-dragging="true"]` while a phone drawer or phone
 * settings stack gesture/spring is active so CSS suspends background stage
 * `backdrop-filter` recalculation, hover transitions, and hit-testing.
 * Returns an idempotent release function.
 */
export function acquireDrawerDragging(): () => void {
  let released = false;
  drawerDraggingCount += 1;
  if (drawerDraggingCount === 1 && typeof document !== "undefined" && document.documentElement) {
    document.documentElement.dataset.drawerDragging = "true";
  }
  return () => {
    if (released) return;
    released = true;
    drawerDraggingCount = Math.max(0, drawerDraggingCount - 1);
    if (drawerDraggingCount === 0 && typeof document !== "undefined" && document.documentElement) {
      delete document.documentElement.dataset.drawerDragging;
    }
  };
}

/** Diagnostic reader for unit tests verifying reference-counted isolation. */
export function activeDrawerDraggingCount(): number {
  return drawerDraggingCount;
}
