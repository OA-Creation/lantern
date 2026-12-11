import assert from "node:assert/strict";
import test from "node:test";

import { pageTurnAnimationOptions } from "../src/components/reading-mode-options.ts";
import {
  createDefaultReaderSettings,
  DEFAULT_PAGE_TURN_ANIMATION,
  migratePageTurnAnimation,
  PAGE_TURN_ANIMATIONS,
  resolveReaderSettings,
} from "../src/pages/reader/useReaderSettingsSync.ts";

test("new installs default to paginated reading with P2 cover turn animation", () => {
  const defaults = createDefaultReaderSettings();
  assert.equal(defaults.readingMode, "paginated");
  assert.equal(defaults.pageTurnAnimation, "cover");
  assert.equal(DEFAULT_PAGE_TURN_ANIMATION, "cover");
  assert.deepEqual([...PAGE_TURN_ANIMATIONS], ["cover", "slide", "curl", "light"]);
});

test("picker exposes the four current styles (P2 cover / P1 slide / 2B curl / P3 light) in order", () => {
  const options = pageTurnAnimationOptions((key) => key);
  assert.deepEqual(options, [
    { value: "cover", label: "readerSettings.animationCover" },
    { value: "slide", label: "readerSettings.animationSlide" },
    { value: "curl", label: "readerSettings.animationCurl" },
    { value: "light", label: "readerSettings.animationLight" },
  ]);
  for (const retired of ["book", "vertical", "fade", "none"]) {
    assert.equal(options.some((opt) => (opt.value as string) === retired), false);
  }
});

test("migratePageTurnAnimation keeps all active styles verbatim", () => {
  assert.equal(migratePageTurnAnimation("cover"), "cover");
  assert.equal(migratePageTurnAnimation("slide"), "slide");
  assert.equal(migratePageTurnAnimation("curl"), "curl");
  assert.equal(migratePageTurnAnimation("light"), "light");
});

test("migratePageTurnAnimation safely migrates every retired legacy style", () => {
  assert.equal(migratePageTurnAnimation("book"), "cover");
  assert.equal(migratePageTurnAnimation("vertical"), "slide");
  assert.equal(migratePageTurnAnimation("fade"), "light");
  assert.equal(migratePageTurnAnimation("none"), "light");
});

test("migratePageTurnAnimation never throws on unknown, empty, or malformed values and falls back to cover", () => {
  const unknowns: Array<string | null | undefined> = [
    undefined,
    null,
    "",
    "   ",
    "3d",
    "flip",
    "CURL",
    "COVER",
    "Slide",
    "book ",
    "__proto__",
    "constructor",
    "toString",
    "{}",
  ];
  for (const raw of unknowns) {
    assert.equal(migratePageTurnAnimation(raw), "cover", `unexpected result for ${String(raw)}`);
    assert.equal(migratePageTurnAnimation(raw, "slide"), "slide", `custom fallback for ${String(raw)}`);
  }
});

test("resolveReaderSettings migrates stored legacy and unknown page_turn_animation without throwing", () => {
  const previous = { ...createDefaultReaderSettings(), pageTurnAnimation: "slide" as const };

  // Absent key preserves previous state.
  assert.equal(resolveReaderSettings(previous, {}, {}).pageTurnAnimation, "slide");

  // Every active value survives.
  assert.equal(resolveReaderSettings(previous, { page_turn_animation: "cover" }, {}).pageTurnAnimation, "cover");
  assert.equal(resolveReaderSettings(previous, { page_turn_animation: "slide" }, {}).pageTurnAnimation, "slide");
  assert.equal(resolveReaderSettings(previous, { page_turn_animation: "curl" }, {}).pageTurnAnimation, "curl");
  assert.equal(resolveReaderSettings(previous, { page_turn_animation: "light" }, {}).pageTurnAnimation, "light");

  // Every retired legacy value maps cleanly.
  assert.equal(resolveReaderSettings(previous, { page_turn_animation: "book" }, {}).pageTurnAnimation, "cover");
  assert.equal(resolveReaderSettings(previous, { page_turn_animation: "vertical" }, {}).pageTurnAnimation, "slide");
  assert.equal(resolveReaderSettings(previous, { page_turn_animation: "fade" }, {}).pageTurnAnimation, "light");
  assert.equal(resolveReaderSettings(previous, { page_turn_animation: "none" }, {}).pageTurnAnimation, "light");

  // Unknown or blank stored values fall back to default P2 cover without throwing.
  for (const raw of ["", "3d", "CURL", "COVER", "unknown-style"]) {
    assert.equal(
      resolveReaderSettings(previous, { page_turn_animation: raw }, {}).pageTurnAnimation,
      "cover",
      `resolveReaderSettings failed for "${raw}"`,
    );
  }
});
