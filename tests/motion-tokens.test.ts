import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { scanFile } from "../scripts/check-design.mjs";
import {
  COMPOSITOR_CURVES,
  COMPOSITOR_TIMING,
  MOTION_CSS_VARS,
  MOTION_TOKENS,
  motionDuration,
  motionEasing,
  parseCssDurationMs,
  readCssDurationMs,
  SPRING_TOKENS,
} from "../src/components/motion.ts";
import {
  PHONE_SPRING_MAX_DT_SEC,
  PHONE_SPRING_OMEGA,
  PHONE_SPRING_POS_EPS,
  PHONE_SPRING_VEL_EPS,
} from "../src/components/phone-swipe-engine.ts";
import {
  DRAWER_SPRING_MAX_SEC,
  DRAWER_SPRING_OMEGA_CLOSE,
  DRAWER_SPRING_OMEGA_OPEN,
  DRAWER_SPRING_POSITION_EPSILON,
  DRAWER_SPRING_VELOCITY_EPSILON,
} from "../src/components/phone-drawer-motion.ts";
import {
  SHEET_ENTER_SPRING_OMEGA,
  SHEET_EXIT_SPRING_OMEGA,
} from "../src/components/ui/bottom-sheet-drag.ts";
import { readBookCloseDurationMs } from "../src/utils/book-return-morph.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

/** Extracts top-level `:root { ... }` custom properties from `src/index.css` (excluding `@supports` overrides). */
function parseRootCssVars(css: string): Map<string, string> {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const vars = new Map<string, string>();
  // Match top-level `:root { ... }` blocks (starting at column 0, not indented inside `@supports` / `@media`).
  for (const match of stripped.matchAll(/^:root\s*\{([^{}]*)\}/gm)) {
    for (const decl of match[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
      vars.set(decl[1], decl[2].replace(/\s+/g, " ").trim());
    }
  }
  return vars;
}

const MOTION_CSS_VAR_NAME =
  /^--(?:motion|ease|spring|page-turn|book-close-duration|reader-panel|press-color-duration|press-scale-duration|stagger-|scrim-|palette-enter-duration|pop-exit-duration|dialog-exit-duration|toast-exit-duration|route-)/;

test("MOTION_CSS_VARS matches every motion custom property in src/index.css :root 1:1", () => {
  const css = read("src/index.css");
  const rootVars = parseRootCssVars(css);

  for (const [name, expected] of Object.entries(MOTION_CSS_VARS)) {
    assert.equal(
      rootVars.get(name),
      expected,
      `src/index.css :root ${name} must match MOTION_CSS_VARS (${expected})`,
    );
  }

  const motionRootNames = [...rootVars.keys()].filter((name) => MOTION_CSS_VAR_NAME.test(name)).sort();
  const tokenNames = Object.keys(MOTION_CSS_VARS).sort();
  assert.deepEqual(
    motionRootNames,
    tokenNames,
    "Every motion CSS variable in src/index.css :root must be registered in MOTION_CSS_VARS",
  );
});

test("src/index.css has zero bare motion-duration or motion-easing literals", () => {
  const css = read("src/index.css");
  const hits = scanFile("src/index.css", css);
  assert.deepEqual(hits["motion-duration"] ?? [], []);
  assert.deepEqual(hits["motion-easing"] ?? [], []);
});

test("no new CSS linear() curves are introduced in JS tokens or outside the existing @supports spring block", () => {
  for (const [name, value] of Object.entries(MOTION_TOKENS.easing)) {
    assert.doesNotMatch(value, /\blinear\(/, `MOTION_TOKENS.easing.${name} must not use CSS linear()`);
  }
  for (const [name, value] of Object.entries(COMPOSITOR_CURVES)) {
    assert.doesNotMatch(value, /\blinear\(/, `COMPOSITOR_CURVES.${name} must not use CSS linear()`);
  }
  for (const [name, value] of Object.entries(MOTION_CSS_VARS)) {
    assert.doesNotMatch(value, /\blinear\(/, `MOTION_CSS_VARS[${name}] must not use CSS linear()`);
  }

  const css = read("src/index.css").replace(/\/\*[\s\S]*?\*\//g, "");
  const linearCalls = [...css.matchAll(/\blinear\(/g)];
  // Exactly three matches in index.css: the `@supports (transition-timing-function: linear(0, 1))`
  // probe plus the two pre-existing `--spring-smooth` and `--spring-bouncy` overrides inside it.
  assert.equal(linearCalls.length, 3, `expected only the pre-existing @supports linear() block, found ${linearCalls.length}`);
});

test("all four timing systems converge onto MOTION_TOKENS without altering existing values", () => {
  // 1. Core CSS token fallbacks
  assert.equal(motionDuration("instant"), 100);
  assert.equal(motionDuration("exit"), 150);
  assert.equal(motionDuration("fast"), 280);
  assert.equal(motionDuration("base"), 360);
  assert.equal(motionDuration("travel"), 440);
  assert.equal(motionEasing("out-soft"), MOTION_TOKENS.easing["out-soft"]);
  assert.equal(motionEasing("in-out-soft"), MOTION_TOKENS.easing["in-out-soft"]);
  assert.equal(motionEasing("exit"), MOTION_TOKENS.easing.exit);
  assert.equal(motionEasing("spring-smooth"), MOTION_TOKENS.easing["spring-smooth"]);
  assert.equal(motionEasing("spring-bouncy"), MOTION_TOKENS.easing["spring-bouncy"]);

  // 2. Compositor overlay timings & curves
  assert.strictEqual(COMPOSITOR_CURVES, MOTION_TOKENS.compositor.curves);
  assert.strictEqual(COMPOSITOR_TIMING, MOTION_TOKENS.compositor.duration);

  // 3. Critically-damped spring constants across swipe engine, drawer motion, and bottom sheet
  assert.strictEqual(SPRING_TOKENS, MOTION_TOKENS.spring);
  assert.equal(PHONE_SPRING_OMEGA, 28);
  assert.equal(PHONE_SPRING_OMEGA, SPRING_TOKENS.snappyOmega);
  assert.equal(PHONE_SPRING_MAX_DT_SEC, SPRING_TOKENS.maxDtSec);
  assert.equal(PHONE_SPRING_POS_EPS, SPRING_TOKENS.positionEps);
  assert.equal(PHONE_SPRING_VEL_EPS, SPRING_TOKENS.velocityEps);

  assert.equal(DRAWER_SPRING_OMEGA_OPEN, 18);
  assert.equal(DRAWER_SPRING_OMEGA_OPEN, SPRING_TOKENS.drawerOpenOmega);
  assert.equal(DRAWER_SPRING_OMEGA_CLOSE, 22);
  assert.equal(DRAWER_SPRING_OMEGA_CLOSE, SPRING_TOKENS.drawerCloseOmega);
  assert.equal(DRAWER_SPRING_POSITION_EPSILON, SPRING_TOKENS.drawerPositionEps);
  assert.equal(DRAWER_SPRING_VELOCITY_EPSILON, SPRING_TOKENS.velocityEps);
  assert.equal(DRAWER_SPRING_MAX_SEC, SPRING_TOKENS.drawerMaxSec);

  assert.equal(SHEET_ENTER_SPRING_OMEGA, 28);
  assert.equal(SHEET_ENTER_SPRING_OMEGA, SPRING_TOKENS.snappyOmega);
  assert.equal(SHEET_EXIT_SPRING_OMEGA, 36);
  assert.equal(SHEET_EXIT_SPRING_OMEGA, SPRING_TOKENS.sheetExitOmega);

  // 4. Reader page-turn, book-close, and floating-panel timings preserved verbatim
  assert.deepEqual(MOTION_TOKENS.reader, {
    pageTurnMs: 300,
    pageTurnCoverMs: 280,
    pageTurnLightMs: 180,
    bookCloseMs: 340,
    panelEnterMs: 380,
    panelExitMs: 240,
  });
  assert.equal(readBookCloseDurationMs(), 340);

  // Consumer modules reference SPRING_TOKENS / MOTION_TOKENS instead of parallel literals.
  assert.match(read("src/components/phone-swipe-engine.ts"), /SPRING_TOKENS\.snappyOmega/);
  assert.match(read("src/components/phone-drawer-motion.ts"), /SPRING_TOKENS\.drawerOpenOmega/);
  assert.match(read("src/components/phone-drawer-motion.ts"), /SPRING_TOKENS\.drawerCloseOmega/);
  assert.match(read("src/components/ui/bottom-sheet-drag.ts"), /SPRING_TOKENS\.snappyOmega/);
  assert.match(read("src/components/ui/bottom-sheet-drag.ts"), /SPRING_TOKENS\.sheetExitOmega/);
  assert.match(read("src/components/page-turn-transition.ts"), /MOTION_TOKENS\.reader\.pageTurnMs/);
  assert.match(read("src/utils/book-return-morph.ts"), /MOTION_TOKENS\.reader\.bookCloseMs/);
});

test("parseCssDurationMs and readCssDurationMs handle ms, s, zero, and fallbacks", () => {
  assert.equal(parseCssDurationMs("280ms"), 280);
  assert.equal(parseCssDurationMs(" 0.34s "), 340);
  assert.equal(parseCssDurationMs("0ms"), 0);
  assert.ok(Number.isNaN(parseCssDurationMs("")));
  assert.ok(Number.isNaN(parseCssDurationMs("auto")));

  const fakeRoot = (value: string) =>
    ({
      ownerDocument: {
        defaultView: {
          getComputedStyle: () => ({
            getPropertyValue: () => value,
          }),
        },
      },
    }) as unknown as Element;

  assert.equal(readCssDurationMs("--page-turn", 300, { root: fakeRoot("0.25s") }), 250);
  assert.equal(readCssDurationMs("--page-turn", 300, { root: fakeRoot("180ms") }), 180);
  assert.equal(readCssDurationMs("--page-turn", 300, { root: fakeRoot("") }), 300);
  assert.equal(readCssDurationMs("--book-close-duration", 340, { root: fakeRoot("0ms") }), 0);
  assert.equal(readCssDurationMs("--book-close-duration", 340, { root: fakeRoot("0ms"), positiveOnly: true }), 340);
});
