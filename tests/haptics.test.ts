import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { hapticCommand, hapticsEnabledFrom, shouldFireHapticOnCommit } from "../src/services/haptics.ts";
import { sheetDetentZone } from "../src/components/ui/bottom-sheet-drag.ts";
import { chapterTickIndexAtFraction } from "../src/pages/reader/progress-scrubber-math.ts";

test("each data-haptic kind maps to one plugin command", () => {
  assert.deepEqual(hapticCommand("light"), { cmd: "plugin:haptics|impact_feedback", args: { style: "light" } });
  assert.deepEqual(hapticCommand("medium"), { cmd: "plugin:haptics|impact_feedback", args: { style: "medium" } });
  assert.deepEqual(hapticCommand("select"), { cmd: "plugin:haptics|selection_feedback" });
  assert.deepEqual(hapticCommand("success"), { cmd: "plugin:haptics|notification_feedback", args: { type: "success" } });
  assert.deepEqual(hapticCommand("warning"), { cmd: "plugin:haptics|notification_feedback", args: { type: "warning" } });
  assert.deepEqual(hapticCommand("error"), { cmd: "plugin:haptics|notification_feedback", args: { type: "error" } });
});

test("mobile capability grants notification_feedback for H1 vocab save feedback", () => {
  const capability = JSON.parse(readFileSync("src-tauri/capabilities/mobile.json", "utf8")) as {
    permissions: string[];
  };
  assert.ok(capability.permissions.includes("haptics:allow-impact-feedback"));
  assert.ok(capability.permissions.includes("haptics:allow-selection-feedback"));
  assert.ok(capability.permissions.includes("haptics:allow-notification-feedback"));
});

test("an unknown or missing kind does nothing", () => {
  for (const kind of [undefined, null, "", "heavy", "LIGHT", "SUCCESS"]) {
    assert.equal(hapticCommand(kind), null);
  }
});

test("haptics are on unless the switch was turned off", () => {
  assert.equal(hapticsEnabledFrom(undefined), true);
  assert.equal(hapticsEnabledFrom(null), true);
  assert.equal(hapticsEnabledFrom("true"), true);
  assert.equal(hapticsEnabledFrom("false"), false);
});

test("haptics trigger when a primary tap commits (click), not on pointerdown", () => {
  assert.equal(shouldFireHapticOnCommit({ isPrimary: true, button: 0 }), true);
  assert.equal(shouldFireHapticOnCommit({ isPrimary: false, button: 0 }), false);
  assert.equal(shouldFireHapticOnCommit({ isPrimary: true, button: 2 }), false);
  const source = readFileSync("src/services/haptics.ts", "utf8");
  assert.match(source, /addEventListener\(\s*"click"/);
});

test("the start of a scroll never fires a haptic", () => {
  // A touch that lands on a book cover and then scrolls the shelf sends pointerdown,
  // touchstart and pointercancel, but never click. Haptics must not listen to any of them.
  const source = readFileSync("src/services/haptics.ts", "utf8");
  for (const type of ["pointerdown", "touchstart", "pointermove", "touchmove", "pointercancel", "scroll"]) {
    assert.doesNotMatch(source, new RegExp(`addEventListener\\(\\s*"${type}"`), `haptics must not fire on ${type}`);
  }
});

test("sheetDetentZone tracks half/full crossing for H1 bottom-sheet detent haptic", () => {
  // For containerHeight=800, half=440, midpoint=(440+800)/2=620.
  assert.equal(sheetDetentZone(440, 800), "half");
  assert.equal(sheetDetentZone(610, 800), "half");
  assert.equal(sheetDetentZone(630, 800), "full");
  assert.equal(sheetDetentZone(740, 800), "full");
});

test("chapterTickIndexAtFraction identifies chapter tick crossings for scrubber haptic", () => {
  const ticks = [
    { fraction: 0.1, label: "Ch 1" },
    { fraction: 0.45, label: "Ch 2" },
    { fraction: 0.8, label: "Ch 3" },
  ];
  assert.equal(chapterTickIndexAtFraction([], 0.5), -1);
  assert.equal(chapterTickIndexAtFraction(ticks, 0.02), 0);
  assert.equal(chapterTickIndexAtFraction(ticks, 0.44), 0);
  assert.equal(chapterTickIndexAtFraction(ticks, 0.45), 1);
  assert.equal(chapterTickIndexAtFraction(ticks, 0.79), 1);
  assert.equal(chapterTickIndexAtFraction(ticks, 0.8), 2);
});

test("H1 matrix keeps chrome silent and wires key milestones", () => {
  const bottomSheet = readFileSync("src/components/ui/BottomSheet.tsx", "utf8");
  const scrubber = readFileSync("src/components/ProgressScrubber.tsx", "utf8");
  const collect = readFileSync("src/components/vocab/collect.ts", "utf8");
  const bookmarks = readFileSync("src/hooks/useBookmarks.ts", "utf8");
  const foliateView = readFileSync("src/pages/reader/useFoliateView.ts", "utf8");
  const interactions = readFileSync("src/pages/reader/useReaderInteractions.ts", "utf8");

  assert.doesNotMatch(bottomSheet, /data-haptic="light"/);
  assert.match(bottomSheet, /triggerHaptic\("select"\)/);
  assert.match(scrubber, /triggerHaptic\("select"\)/);
  assert.match(collect, /triggerHaptic\("success"\)/);
  assert.match(collect, /triggerHaptic\("error"\)/);
  assert.match(bookmarks, /triggerHaptic\("light"\)/);
  assert.doesNotMatch(foliateView, /triggerHaptic/);
  assert.match(interactions, /triggerHaptic\("light"\)/);
});

test("reader page turns (in-chapter and cross-chapter) never trigger haptics", () => {
  const foliateView = readFileSync("src/pages/reader/useFoliateView.ts", "utf8");
  const pageTurnInput = readFileSync("src/pages/reader/usePageTurnInput.ts", "utf8");
  const pageTurnTransition = readFileSync("src/components/page-turn-transition.ts", "utf8");
  const textBookReader = readFileSync("src/components/TextBookReader.tsx", "utf8");
  const paginator = readFileSync("public/foliate-js/paginator.js", "utf8");
  const hapticsDoc = readFileSync("src/services/haptics.ts", "utf8");

  for (const [name, source] of [
    ["useFoliateView.ts", foliateView],
    ["usePageTurnInput.ts", pageTurnInput],
    ["page-turn-transition.ts", pageTurnTransition],
    ["TextBookReader.tsx", textBookReader],
    ["paginator.js", paginator],
  ] as const) {
    assert.doesNotMatch(source, /triggerHaptic/, `${name} must not trigger haptics on page turns`);
    assert.doesNotMatch(source, /data-haptic/, `${name} must not attach data-haptic to page-turn surfaces`);
  }

  // Only the 500 ms long-press menu in useReaderInteractions keeps a light haptic.
  const interactions = readFileSync("src/pages/reader/useReaderInteractions.ts", "utf8");
  const interactionHaptics = interactions.match(/triggerHaptic\(/g) ?? [];
  assert.equal(interactionHaptics.length, 1);
  assert.doesNotMatch(hapticsDoc, /chapter-boundary turns/i);
});
