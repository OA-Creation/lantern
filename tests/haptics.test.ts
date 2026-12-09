import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { hapticCommand, hapticsEnabledFrom, shouldFireHapticPointerDown } from "../src/services/haptics.ts";

test("each data-haptic kind maps to one plugin command", () => {
  assert.deepEqual(hapticCommand("light"), { cmd: "plugin:haptics|impact_feedback", args: { style: "light" } });
  assert.deepEqual(hapticCommand("medium"), { cmd: "plugin:haptics|impact_feedback", args: { style: "medium" } });
  assert.deepEqual(hapticCommand("select"), { cmd: "plugin:haptics|selection_feedback" });
});

test("an unknown or missing kind does nothing", () => {
  for (const kind of [undefined, null, "", "heavy", "LIGHT"]) {
    assert.equal(hapticCommand(kind), null);
  }
});

test("haptics are on unless the switch was turned off", () => {
  assert.equal(hapticsEnabledFrom(undefined), true);
  assert.equal(hapticsEnabledFrom(null), true);
  assert.equal(hapticsEnabledFrom("true"), true);
  assert.equal(hapticsEnabledFrom("false"), false);
});

test("haptics trigger on primary pointerdown rather than waiting for click", () => {
  assert.equal(shouldFireHapticPointerDown({ isPrimary: true, button: 0 }), true);
  assert.equal(shouldFireHapticPointerDown({ isPrimary: false, button: 0 }), false);
  assert.equal(shouldFireHapticPointerDown({ isPrimary: true, button: 2 }), false);
  const source = readFileSync("src/services/haptics.ts", "utf8");
  assert.match(source, /addEventListener\(\s*"pointerdown"/);
});
