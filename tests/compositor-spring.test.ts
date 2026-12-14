import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  runCompositorSpring,
  sampleSpring,
  springPositionAt,
  SPRING_MAX_KEYFRAMES,
  type SpringTrack,
} from "../src/components/compositor-spring.ts";
import { PHONE_SPRING_OMEGA, stepAnalyticalSpring } from "../src/components/phone-swipe-engine.ts";

const STEP = 1 / 120;

/** The positions the old rAF loop drew at a steady 120Hz, until it settled. */
function rafPositions(from: number, to: number, velocity: number): number[] {
  const positions = [from];
  let position = from;
  let v = velocity;
  for (let i = 0; i < 240; i += 1) {
    const next = stepAnalyticalSpring(position, to, v, STEP, PHONE_SPRING_OMEGA);
    position = next.position;
    v = next.velocity;
    if (next.settled) break;
    positions.push(position);
  }
  positions.push(to);
  return positions;
}

interface FakeAnimation {
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  currentTime: number | null;
  onfinish: (() => void) | null;
  cancelled: boolean;
  finished: Promise<void>;
  cancel: () => void;
}

function fakeElement() {
  const animations: FakeAnimation[] = [];
  const el = {
    style: { transform: "", opacity: "" } as Record<string, string>,
    animate(keyframes: Keyframe[], options: KeyframeAnimationOptions) {
      const animation: FakeAnimation = {
        keyframes,
        options,
        currentTime: 0,
        onfinish: null,
        cancelled: false,
        finished: Promise.resolve(),
        cancel() {
          animation.cancelled = true;
        },
      };
      animations.push(animation);
      return animation;
    },
  };
  return { el: el as unknown as HTMLElement, animations, style: el.style };
}

const slide = (el: HTMLElement): SpringTrack => ({
  el,
  frame: (p) => ({ transform: p > 0 ? `translate3d(${p * 100}px, 0, 0)` : "" }),
});

describe("sampleSpring", () => {
  it("starts at the release point and ends exactly on the target", () => {
    for (const [from, to, v] of [[0, 1, 0], [1, 0, 0], [0.3, 1, 4], [0.8, 0, -12]] as const) {
      const { samples, durationMs } = sampleSpring(from, to, v);
      assert.equal(samples[0].offset, 0);
      assert.equal(samples[0].position, from);
      assert.equal(samples[samples.length - 1].offset, 1);
      assert.equal(samples[samples.length - 1].position, to);
      assert.ok(durationMs > 0);
      assert.ok(samples.length <= SPRING_MAX_KEYFRAMES);
      for (let i = 1; i < samples.length; i += 1) assert.ok(samples[i].offset > samples[i - 1].offset);
    }
  });

  it("follows the same curve the rAF loop drew, release velocity included", () => {
    for (const [from, to, v] of [[0, 1, 0], [0.4, 1, 6], [0.6, 0, -3], [0.5, 1, -2]] as const) {
      const drawn = rafPositions(from, to, v);
      const { samples, durationMs } = sampleSpring(from, to, v);
      const steps = drawn.length - 1;
      assert.ok(Math.abs(durationMs - steps * STEP * 1000) < 1e-6);
      for (const sample of samples) {
        const index = Math.round(sample.offset * steps);
        assert.ok(Math.abs(sample.position - drawn[index]) < 1e-9, `offset ${sample.offset}`);
      }
    }
  });

  it("carries the release velocity: a flick toward the target is ahead and lands sooner", () => {
    const still = sampleSpring(0.3, 1, 0);
    const flick = sampleSpring(0.3, 1, 8);
    const early = 30;
    assert.ok(springPositionAt(flick, early) > springPositionAt(still, early));
    assert.ok(flick.durationMs < still.durationMs);
    // A release moving away from the target first keeps going back before it turns.
    const away = sampleSpring(0.5, 1, -3);
    assert.ok(springPositionAt(away, 10) < 0.5);
  });

  it("has nothing to animate when already at rest on the target", () => {
    const rest = sampleSpring(1, 1, 0);
    assert.equal(rest.durationMs, 0);
    assert.equal(springPositionAt(rest, 50), 1);
  });
});

describe("runCompositorSpring", () => {
  it("is instant under reduced motion", () => {
    const { el, animations, style } = fakeElement();
    let finished = 0;
    const spring = runCompositorSpring({
      tracks: [slide(el)],
      from: 0,
      to: 1,
      velocity: 3,
      reducedMotion: true,
      onFinish: () => {
        finished += 1;
      },
    });
    assert.equal(animations.length, 0);
    assert.equal(finished, 1);
    assert.equal(style.transform, "translate3d(100px, 0, 0)");
    assert.equal(spring.running(), false);
    assert.equal(spring.stop(), 1);
  });

  it("runs sampled keyframes with linear interpolation and commits the target on finish", () => {
    const a = fakeElement();
    const b = fakeElement();
    let finished = 0;
    const spring = runCompositorSpring({
      tracks: [slide(a.el), { el: b.el, frame: (p) => ({ opacity: p }) }],
      from: 0,
      to: 1,
      reducedMotion: false,
      onFinish: () => {
        finished += 1;
      },
    });
    assert.equal(a.animations.length, 1);
    const [animation] = a.animations;
    assert.equal(animation.options.easing, "linear");
    assert.equal(animation.options.fill, "forwards");
    assert.equal(animation.keyframes[0].transform, "none");
    assert.equal(animation.keyframes[animation.keyframes.length - 1].transform, "translate3d(100px, 0, 0)");
    assert.equal(b.animations[0].keyframes[b.animations[0].keyframes.length - 1].opacity, 1);
    assert.equal(spring.running(), true);

    b.animations[0].onfinish?.();
    assert.equal(finished, 1);
    assert.equal(a.style.transform, "translate3d(100px, 0, 0)");
    assert.equal(b.style.opacity, "1");
    assert.ok(a.animations[0].cancelled && b.animations[0].cancelled);
    assert.equal(spring.running(), false);
  });

  it("stops where it is drawn and hands that position back without finishing", () => {
    const { el, animations, style } = fakeElement();
    let finished = 0;
    const spring = runCompositorSpring({
      tracks: [slide(el)],
      from: 1,
      to: 0,
      velocity: -2,
      reducedMotion: false,
      onFinish: () => {
        finished += 1;
      },
    });
    const sampled = sampleSpring(1, 0, -2);
    animations[0].currentTime = 60;
    const expected = springPositionAt(sampled, 60);
    assert.ok(expected > 0 && expected < 1);
    assert.ok(Math.abs(spring.position() - expected) < 1e-12);
    const caught = spring.stop();
    assert.ok(Math.abs(caught - expected) < 1e-12);
    assert.equal(style.transform, `translate3d(${caught * 100}px, 0, 0)`);
    assert.equal(animations[0].cancelled, true);
    animations[0].onfinish?.();
    assert.equal(finished, 0);
    assert.equal(spring.running(), false);
  });
});
