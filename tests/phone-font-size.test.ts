import assert from "node:assert/strict";
import test from "node:test";

import {
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  MEASURE_EM_MIN,
  fontSizeStepFor,
  getEffectiveFontSize,
  getReaderMeasure,
  getTextReaderMeasure,
} from "../src/components/reader-settings.ts";
import {
  createDefaultReaderSettings,
  resolveReaderSettings,
} from "../src/pages/reader/useReaderSettingsSync.ts";

const PHONE_WIDTH = 402;
const PHONE_HEIGHT = 874;

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const ANDROID_PHONE_UA =
  "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";
const MAC_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";

function withUserAgent<T>(userAgent: string, fn: () => T): T {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    value: { userAgent },
    configurable: true,
    writable: true,
  });
  try {
    return fn();
  } finally {
    if (original) {
      Object.defineProperty(globalThis, "navigator", original);
    } else {
      Reflect.deleteProperty(globalThis, "navigator");
    }
  }
}

test("phone defaults start at 18px with narrow shrink off and render at 18px on 402x874", () => {
  for (const ua of [IPHONE_UA, ANDROID_PHONE_UA]) {
    withUserAgent(ua, () => {
      const defaults = createDefaultReaderSettings();
      assert.equal(defaults.fontSize, 18);
      assert.equal(defaults.narrowFontShrink, false);
      assert.equal(defaults.readingMode, "paginated");

      const measure = getReaderMeasure(defaults, PHONE_WIDTH, PHONE_HEIGHT);
      assert.equal(measure.columns, 1);
      assert.equal(measure.fontSize, 18);
      assert.equal(getTextReaderMeasure(defaults, PHONE_WIDTH, 1).fontSize, 18);
    });
  }
});

test("pressing A+ from default 18 on a phone strictly increases rendered size every step until FONT_SIZE_MAX and clamps", () => {
  withUserAgent(IPHONE_UA, () => {
    const step = fontSizeStepFor(true);
    let settings = createDefaultReaderSettings();
    let prevRendered = getReaderMeasure(settings, PHONE_WIDTH, PHONE_HEIGHT).fontSize;
    assert.equal(prevRendered, 18);

    const stepsToMax = Math.ceil((FONT_SIZE_MAX - settings.fontSize) / step);
    for (let i = 0; i < stepsToMax; i += 1) {
      const nextSize = Math.min(FONT_SIZE_MAX, settings.fontSize + step);
      settings = { ...settings, fontSize: nextSize };

      const measure = getReaderMeasure(settings, PHONE_WIDTH, PHONE_HEIGHT);
      assert.ok(
        measure.fontSize > prevRendered,
        `step ${i + 1}: expected rendered size ${measure.fontSize} > ${prevRendered}`,
      );
      assert.equal(measure.fontSize, nextSize);
      assert.equal(measure.columns, 1);
      assert.equal(getTextReaderMeasure(settings, PHONE_WIDTH, 1).fontSize, nextSize);

      prevRendered = measure.fontSize;
    }

    assert.equal(settings.fontSize, FONT_SIZE_MAX);
    assert.equal(prevRendered, FONT_SIZE_MAX);

    // Extra presses past the ceiling stay clamped at FONT_SIZE_MAX.
    for (let i = 0; i < 5; i += 1) {
      const clamped = Math.min(FONT_SIZE_MAX, settings.fontSize + step);
      settings = { ...settings, fontSize: clamped };
      assert.equal(settings.fontSize, FONT_SIZE_MAX);
      assert.equal(getReaderMeasure(settings, PHONE_WIDTH, PHONE_HEIGHT).fontSize, FONT_SIZE_MAX);
      assert.equal(getTextReaderMeasure(settings, PHONE_WIDTH, 1).fontSize, FONT_SIZE_MAX);
    }
  });
});

test("pressing A- from default 18 on a phone strictly decreases rendered size every step until FONT_SIZE_MIN and clamps", () => {
  withUserAgent(IPHONE_UA, () => {
    const step = fontSizeStepFor(true);
    let settings = createDefaultReaderSettings();
    let prevRendered = getReaderMeasure(settings, PHONE_WIDTH, PHONE_HEIGHT).fontSize;
    assert.equal(prevRendered, 18);

    const stepsToMin = Math.ceil((settings.fontSize - FONT_SIZE_MIN) / step);
    for (let i = 0; i < stepsToMin; i += 1) {
      const nextSize = Math.max(FONT_SIZE_MIN, settings.fontSize - step);
      settings = { ...settings, fontSize: nextSize };

      const measure = getReaderMeasure(settings, PHONE_WIDTH, PHONE_HEIGHT);
      assert.ok(
        measure.fontSize < prevRendered,
        `step ${i + 1}: expected rendered size ${measure.fontSize} < ${prevRendered}`,
      );
      assert.equal(measure.fontSize, nextSize);
      assert.equal(measure.columns, 1);
      assert.equal(getTextReaderMeasure(settings, PHONE_WIDTH, 1).fontSize, nextSize);

      prevRendered = measure.fontSize;
    }

    assert.equal(settings.fontSize, FONT_SIZE_MIN);
    assert.equal(prevRendered, FONT_SIZE_MIN);

    // Extra presses past the floor stay clamped at FONT_SIZE_MIN.
    for (let i = 0; i < 5; i += 1) {
      const clamped = Math.max(FONT_SIZE_MIN, settings.fontSize - step);
      settings = { ...settings, fontSize: clamped };
      assert.equal(settings.fontSize, FONT_SIZE_MIN);
      assert.equal(getReaderMeasure(settings, PHONE_WIDTH, PHONE_HEIGHT).fontSize, FONT_SIZE_MIN);
      assert.equal(getTextReaderMeasure(settings, PHONE_WIDTH, 1).fontSize, FONT_SIZE_MIN);
    }
  });
});

test("paginated mode on a 402x874 phone stays single-column and honours every stepped size", () => {
  withUserAgent(IPHONE_UA, () => {
    const step = fontSizeStepFor(true);
    const base = { ...createDefaultReaderSettings(), readingMode: "paginated" as const };
    for (let size = FONT_SIZE_MIN; size <= FONT_SIZE_MAX; size += step) {
      const measure = getReaderMeasure({ ...base, fontSize: size }, PHONE_WIDTH, PHONE_HEIGHT);
      assert.equal(measure.columns, 1);
      assert.equal(measure.fontSize, size);
    }
  });
});

test("resolveReaderSettings forces narrowFontShrink off on a phone even when legacy settings say true", () => {
  for (const ua of [IPHONE_UA, ANDROID_PHONE_UA]) {
    withUserAgent(ua, () => {
      const stalePrevious = {
        ...createDefaultReaderSettings(),
        fontSize: 22,
        narrowFontShrink: true,
      };
      const resolved = resolveReaderSettings(stalePrevious, {
        narrow_font_shrink: "true",
        font_size: "24",
      });

      assert.equal(resolved.narrowFontShrink, false);
      assert.equal(resolved.fontSize, 24);
      assert.equal(getReaderMeasure(resolved, PHONE_WIDTH, PHONE_HEIGHT).fontSize, 24);
      assert.equal(
        getEffectiveFontSize(resolved, PHONE_WIDTH * (1 - resolved.margins / 100)),
        24,
      );
      assert.equal(getTextReaderMeasure(resolved, PHONE_WIDTH, 1).fontSize, 24);
    });
  }

  // Contrast: `getEffectiveFontSize` itself is platform-agnostic and shrinks when
  // `narrowFontShrink` is true, and non-phone devices keep `narrow_font_shrink: "true"`.
  const shrunk = Math.floor((PHONE_WIDTH * 0.96) / MEASURE_EM_MIN);
  assert.equal(getEffectiveFontSize({ fontSize: 24, narrowFontShrink: true }, PHONE_WIDTH * 0.96), shrunk);
  assert.ok(shrunk < 18);

  withUserAgent(MAC_UA, () => {
    const resolved = resolveReaderSettings(createDefaultReaderSettings(), {
      narrow_font_shrink: "true",
      font_size: "24",
    });
    assert.equal(resolved.narrowFontShrink, true);
    assert.equal(getReaderMeasure(resolved, PHONE_WIDTH, PHONE_HEIGHT).fontSize, shrunk);
  });
});
