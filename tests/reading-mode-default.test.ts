import assert from "node:assert/strict";
import test from "node:test";

import { isPhoneUserAgent } from "../src/services/platform.ts";
import {
  defaultReadingModeFor,
  PREVIOUS_READING_MODE_DEFAULT_MARKER,
  READING_MODE_DEFAULT_MARKER,
  readingModeDefaultRows,
} from "../src/pages/reader/reading-mode-default.ts";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const IPAD = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const ANDROID_PHONE = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";
const ANDROID_TABLET = "Mozilla/5.0 (Linux; Android 15; SM-X910) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0";

test("fresh installs default to paginated reading on phones, tablets, and computers", () => {
  const modeFor = (ua: string) => defaultReadingModeFor(isPhoneUserAgent(ua));
  assert.equal(modeFor(IPHONE), "paginated");
  assert.equal(modeFor(ANDROID_PHONE), "paginated");
  assert.equal(modeFor(IPAD), "paginated");
  assert.equal(modeFor(ANDROID_TABLET), "paginated");
  assert.equal(modeFor(WINDOWS), "paginated");
});

test("an existing phone install that used the v1 scrolling default keeps scrolling", () => {
  assert.deepEqual(
    readingModeDefaultRows({ [PREVIOUS_READING_MODE_DEFAULT_MARKER]: "1" }, true),
    {
      reading_mode: "scrolling",
      [READING_MODE_DEFAULT_MARKER]: "1",
    },
  );
  // Desktop and tablet under v1 were already paginated, so they only get the v2 marker.
  assert.deepEqual(
    readingModeDefaultRows({ [PREVIOUS_READING_MODE_DEFAULT_MARKER]: "1" }, false),
    { [READING_MODE_DEFAULT_MARKER]: "1" },
  );
});

test("a fresh install, or a reader who explicitly picked a mode, only gets the marker", () => {
  assert.deepEqual(readingModeDefaultRows({}, true), { [READING_MODE_DEFAULT_MARKER]: "1" });
  assert.deepEqual(readingModeDefaultRows({}, false), { [READING_MODE_DEFAULT_MARKER]: "1" });
  assert.deepEqual(
    readingModeDefaultRows(
      { [PREVIOUS_READING_MODE_DEFAULT_MARKER]: "1", reading_mode: "paginated" },
      true,
    ),
    { [READING_MODE_DEFAULT_MARKER]: "1" },
  );
  assert.deepEqual(
    readingModeDefaultRows({ onboarding_state: "done", reading_mode: "scrolling" }, true),
    { [READING_MODE_DEFAULT_MARKER]: "1" },
  );
});

test("runs once per device", () => {
  assert.equal(
    readingModeDefaultRows({ onboarding_state: "done", [READING_MODE_DEFAULT_MARKER]: "1" }, true),
    null,
  );
});
