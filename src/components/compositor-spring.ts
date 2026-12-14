/**
 * Settles a phone gesture (or a tap-driven push and pop) on the compositor.
 *
 * The finger-following phase writes `transform` directly on each input frame.
 * Once the finger lets go, or a tap starts the move, the rest of the travel is
 * the same critically damped spring as before (`stepAnalyticalSpring`,
 * `PHONE_SPRING_OMEGA`), but sampled up front into Web Animations keyframes
 * with plain `linear` interpolation between samples. WebKit runs such an
 * animation of `transform` / `opacity` in the UI process at the display's
 * rate, so the settle neither drops to 60Hz nor stutters when React commits.
 *
 * Not a CSS `linear()` easing: iOS 18 does not accelerate an animation whose
 * easing is `linear()` (WebKit bug 281429) and runs it on the main thread.
 * Keyframes sampled from the spring with the `linear` keyword between them are
 * accelerated everywhere, and keep the exact curve the rAF loop drew.
 */
import { prefersReducedMotion } from "./motion.ts";
import { PHONE_SPRING_OMEGA, stepAnalyticalSpring } from "./phone-swipe-engine.ts";

/** One sample of the spring: where it is (`position`) at `offset` of the run. */
export interface SpringSample {
  readonly offset: number;
  readonly position: number;
}

export interface SampledSpring {
  readonly samples: readonly SpringSample[];
  /** Total run time in milliseconds; 0 when the spring is already at rest. */
  readonly durationMs: number;
}

/** The step the spring is integrated with when sampling (one 120Hz frame). */
const SAMPLE_STEP_SEC = 1 / 120;
/** Upper bound on keyframes per animation (about one every 10ms for a full move). */
export const SPRING_MAX_KEYFRAMES = 40;
/** A spring that has not settled by then is cut to its target (never reached in practice). */
const SPRING_MAX_STEPS = 240;

/**
 * Samples the phone spring from `from` to `to` (both in `[0, 1]`), starting with
 * `velocityPerSec` (units of position per second, as the rAF loop took it).
 * The first sample is `from` at offset 0, the last is exactly `to` at offset 1.
 */
export function sampleSpring(
  from: number,
  to: number,
  velocityPerSec: number,
  omega: number = PHONE_SPRING_OMEGA,
  maxKeyframes: number = SPRING_MAX_KEYFRAMES,
): SampledSpring {
  const positions = [from];
  let position = from;
  let velocity = Number.isFinite(velocityPerSec) ? velocityPerSec : 0;
  let settled = false;
  for (let step = 0; step < SPRING_MAX_STEPS; step += 1) {
    const next = stepAnalyticalSpring(position, to, velocity, SAMPLE_STEP_SEC, omega);
    position = next.position;
    velocity = next.velocity;
    if (next.settled) {
      settled = true;
      break;
    }
    positions.push(position);
  }
  if (positions.length === 1 && settled) {
    // Already at rest on the target: nothing to animate.
    return { samples: [{ offset: 0, position: to }, { offset: 1, position: to }], durationMs: 0 };
  }
  positions.push(to);

  const steps = positions.length - 1;
  const count = Math.max(2, Math.min(maxKeyframes, positions.length));
  const samples: SpringSample[] = [];
  for (let i = 0; i < count; i += 1) {
    const index = i === count - 1 ? steps : Math.round((i * steps) / (count - 1));
    samples.push({ offset: index / steps, position: positions[index] });
  }
  return { samples, durationMs: steps * SAMPLE_STEP_SEC * 1000 };
}

/** Where the sampled spring is at `elapsedMs`, interpolated as the compositor draws it. */
export function springPositionAt(spring: SampledSpring, elapsedMs: number): number {
  const { samples, durationMs } = spring;
  const last = samples[samples.length - 1];
  if (durationMs <= 0 || elapsedMs >= durationMs) return last.position;
  if (elapsedMs <= 0) return samples[0].position;
  const t = elapsedMs / durationMs;
  for (let i = 1; i < samples.length; i += 1) {
    const b = samples[i];
    if (t <= b.offset) {
      const a = samples[i - 1];
      const span = b.offset - a.offset;
      return span > 0 ? a.position + ((b.position - a.position) * (t - a.offset)) / span : b.position;
    }
  }
  return last.position;
}

/** The compositor properties a track may write. */
export interface SpringFrame {
  readonly transform?: string;
  readonly opacity?: number;
}

/** One element moved by the spring, and its style at each spring position. */
export interface SpringTrack {
  readonly el: HTMLElement;
  readonly frame: (position: number) => SpringFrame;
}

export interface CompositorSpringOptions {
  readonly tracks: readonly SpringTrack[];
  /** Spring position now (normally `[0, 1]`). */
  readonly from: number;
  /** Spring position to settle on. */
  readonly to: number;
  /** Release velocity in position units per second (finger px/s ÷ travel px). */
  readonly velocity?: number;
  readonly omega?: number;
  /** Runs once the spring has landed (synchronously when there is nothing to animate). Not after `stop()`. */
  readonly onFinish?: () => void;
  /** Overrides the system preference (tests). */
  readonly reducedMotion?: boolean;
}

export interface CompositorSpring {
  /** True until the spring lands or is stopped. */
  readonly running: () => boolean;
  /** The spring position on screen now. */
  readonly position: () => number;
  /**
   * Freezes the move where it is drawn: reads each element's computed
   * `transform` / `opacity`, writes them inline, cancels the animations and
   * returns the spring position, so a new touch carries on from there with no
   * jump. `onFinish` does not run.
   */
  readonly stop: () => number;
}

function writeFrame(el: HTMLElement, frame: SpringFrame): void {
  if (frame.transform !== undefined) el.style.transform = frame.transform;
  if (frame.opacity !== undefined) el.style.opacity = String(frame.opacity);
}

function toKeyframe(frame: SpringFrame, offset: number): Keyframe {
  const keyframe: Keyframe = { offset };
  // An empty transform is not a keyframe value; `none` interpolates with any function list.
  if (frame.transform !== undefined) keyframe.transform = frame.transform || "none";
  if (frame.opacity !== undefined) keyframe.opacity = frame.opacity;
  return keyframe;
}

function landed(to: number): CompositorSpring {
  return { running: () => false, position: () => to, stop: () => to };
}

/**
 * Runs the spring on every track as one compositor animation each, all on the
 * same timing. Under reduced motion, or where `Element.animate` is missing,
 * the tracks jump to `to` and `onFinish` runs at once.
 */
export function runCompositorSpring(options: CompositorSpringOptions): CompositorSpring {
  const { tracks, from, to, onFinish } = options;
  const reduced = options.reducedMotion ?? prefersReducedMotion();
  const spring = reduced ? null : sampleSpring(from, to, options.velocity ?? 0, options.omega);
  const canAnimate = tracks.every((track) => typeof track.el.animate === "function");

  if (!spring || spring.durationMs <= 0 || !canAnimate || tracks.length === 0) {
    for (const track of tracks) writeFrame(track.el, track.frame(to));
    onFinish?.();
    return landed(to);
  }

  let running = true;
  const animations = tracks.map((track) => {
    // The start frame stays inline under the animation, so a cancel never flashes.
    writeFrame(track.el, track.frame(from));
    const keyframes = spring.samples.map((sample) => toKeyframe(track.frame(sample.position), sample.offset));
    return track.el.animate(keyframes, { duration: spring.durationMs, easing: "linear", fill: "forwards" });
  });

  const elapsed = () => {
    const time = animations[0].currentTime;
    return typeof time === "number" ? time : 0;
  };
  const cancelAll = () => {
    for (const animation of animations) {
      animation.onfinish = null;
      // `finished` rejects on cancel; nothing waits on it.
      void animation.finished.catch(() => undefined);
      animation.cancel();
    }
  };

  // All tracks share one timing, so the last one to finish speaks for them.
  animations[animations.length - 1].onfinish = () => {
    if (!running) return;
    running = false;
    for (const track of tracks) writeFrame(track.el, track.frame(to));
    cancelAll();
    onFinish?.();
  };

  return {
    running: () => running,
    position: () => (running ? springPositionAt(spring, elapsed()) : to),
    stop: () => {
      if (!running) return to;
      running = false;
      const position = springPositionAt(spring, elapsed());
      for (const track of tracks) {
        const frame = track.frame(position);
        const computed = typeof getComputedStyle === "function" ? getComputedStyle(track.el) : null;
        if (frame.transform !== undefined) {
          const drawn = computed?.transform;
          track.el.style.transform = drawn && drawn !== "none" ? drawn : frame.transform;
        }
        if (frame.opacity !== undefined) {
          const drawn = computed?.opacity;
          track.el.style.opacity = drawn ? drawn : String(frame.opacity);
        }
      }
      cancelAll();
      return position;
    },
  };
}
