import assert from "node:assert/strict";
import test, { describe } from "node:test";

import {
  AI_ERROR_CODES,
  aiErrorMessageKey,
  getAiErrorCode,
  isAiErrorCode,
  isAiRetryableError,
  isAiSettingsError,
  type AiErrorCode,
} from "../src/utils/aiError.ts";

describe("AI_ERROR_CODES", () => {
  test("lists all 11 expected error codes in order", () => {
    assert.equal(AI_ERROR_CODES.length, 11);
    assert.deepEqual(AI_ERROR_CODES, [
      "AI_NOT_CONFIGURED",
      "AI_BACKGROUND_NOT_CONFIGURED",
      "AI_KEYS_DISABLED",
      "AI_ALL_KEYS_INVALID",
      "AI_KEYS_COOLING_DOWN",
      "AI_NO_USABLE_KEYS",
      "AI_STREAM_FAILED",
      "AI_PROFILE_NOT_AVAILABLE",
      "AI_CHAT_ANSWER_BUSY",
      "AI_CHAT_NOT_FOUND",
      "AI_CHAT_MESSAGE_NOT_FOUND",
    ]);
  });
});

describe("getAiErrorCode", () => {
  test("extracts every known code from strings, Errors, and custom toString objects", () => {
    for (const code of AI_ERROR_CODES) {
      assert.equal(getAiErrorCode(code), code);
      assert.equal(getAiErrorCode(`Error: ${code} (detail)`), code);
      assert.equal(getAiErrorCode(new Error(`Backend failed with ${code}`)), code);
      assert.equal(getAiErrorCode({ toString: () => code }), code);
    }
  });

  test("handles boundary string cases: empty, casing, partial, and multiple codes", () => {
    assert.equal(getAiErrorCode(""), null);
    assert.equal(getAiErrorCode("ai_not_configured"), null);
    assert.equal(getAiErrorCode("AI_NOT_CONFIGURE"), null);
    // Uses substring matching without word boundaries.
    assert.equal(getAiErrorCode("AI_NOT_CONFIGURED_EXTRA"), "AI_NOT_CONFIGURED");
    // Resolves by AI_ERROR_CODES order rather than position in the message.
    assert.equal(getAiErrorCode("AI_STREAM_FAILED then AI_NOT_CONFIGURED"), "AI_NOT_CONFIGURED");
  });

  test("handles exceptional non-string inputs", () => {
    assert.equal(getAiErrorCode(null), null);
    assert.equal(getAiErrorCode(undefined), null);
    assert.equal(getAiErrorCode(429), null);
    assert.equal(getAiErrorCode({}), null);
    assert.equal(getAiErrorCode({ message: "AI_STREAM_FAILED" }), null);
    assert.equal(getAiErrorCode(Symbol("AI_STREAM_FAILED")), "AI_STREAM_FAILED");
  });
});

describe("isAiErrorCode", () => {
  test("accepts every code in AI_ERROR_CODES", () => {
    for (const code of AI_ERROR_CODES) {
      assert.equal(isAiErrorCode(code), true);
    }
  });

  test("rejects boundary string variations", () => {
    assert.equal(isAiErrorCode(""), false);
    assert.equal(isAiErrorCode(" AI_NOT_CONFIGURED"), false);
    assert.equal(isAiErrorCode("AI_NOT_CONFIGURED "), false);
    assert.equal(isAiErrorCode("AI_NOT_CONFIGURED_EXTRA"), false);
    assert.equal(isAiErrorCode("ai_not_configured"), false);
  });

  test("rejects non-string and boxed values", () => {
    assert.equal(isAiErrorCode(null), false);
    assert.equal(isAiErrorCode(undefined), false);
    assert.equal(isAiErrorCode(123), false);
    assert.equal(isAiErrorCode({}), false);
    assert.equal(isAiErrorCode(["AI_NOT_CONFIGURED"]), false);
    assert.equal(isAiErrorCode(new Error("AI_NOT_CONFIGURED")), false);
    assert.equal(isAiErrorCode(new String("AI_NOT_CONFIGURED")), false);
  });
});

describe("isAiSettingsError", () => {
  const settingsCodes: AiErrorCode[] = [
    "AI_NOT_CONFIGURED",
    "AI_BACKGROUND_NOT_CONFIGURED",
    "AI_KEYS_DISABLED",
    "AI_ALL_KEYS_INVALID",
    "AI_NO_USABLE_KEYS",
    "AI_PROFILE_NOT_AVAILABLE",
  ];
  const nonSettingsCodes: AiErrorCode[] = [
    "AI_KEYS_COOLING_DOWN",
    "AI_STREAM_FAILED",
    "AI_CHAT_ANSWER_BUSY",
    "AI_CHAT_NOT_FOUND",
    "AI_CHAT_MESSAGE_NOT_FOUND",
  ];

  test("classifies settings vs non-settings error codes", () => {
    for (const code of settingsCodes) {
      assert.equal(isAiSettingsError(code), true, code);
    }
    for (const code of nonSettingsCodes) {
      assert.equal(isAiSettingsError(code), false, code);
    }
  });

  test("returns false for null and invalid runtime values", () => {
    assert.equal(isAiSettingsError(null), false);
    assert.equal(isAiSettingsError(undefined as unknown as AiErrorCode | null), false);
    assert.equal(isAiSettingsError("AI_UNKNOWN" as AiErrorCode), false);
  });
});

describe("isAiRetryableError", () => {
  const retryableCodes = new Set<AiErrorCode>(["AI_KEYS_COOLING_DOWN", "AI_STREAM_FAILED"]);

  test("classifies only cooling-down and stream-failed as retryable", () => {
    for (const code of AI_ERROR_CODES) {
      assert.equal(isAiRetryableError(code), retryableCodes.has(code), code);
    }
  });

  test("treats AI_KEYS_COOLING_DOWN as retryable only and keeps settings/retryable disjoint", () => {
    assert.equal(isAiRetryableError("AI_KEYS_COOLING_DOWN"), true);
    assert.equal(isAiSettingsError("AI_KEYS_COOLING_DOWN"), false);
    for (const code of AI_ERROR_CODES) {
      assert.equal(
        isAiSettingsError(code) && isAiRetryableError(code),
        false,
        `${code} should not be both a settings error and retryable`,
      );
    }
  });

  test("returns false for null and invalid runtime values", () => {
    assert.equal(isAiRetryableError(null), false);
    assert.equal(isAiRetryableError(undefined as unknown as AiErrorCode | null), false);
    assert.equal(isAiRetryableError("AI_UNKNOWN" as AiErrorCode), false);
  });
});

describe("aiErrorMessageKey", () => {
  test("maps all 11 error codes to their exact i18n keys", () => {
    const expected: Record<AiErrorCode, string> = {
      AI_NOT_CONFIGURED: "ai.notConfigured",
      AI_BACKGROUND_NOT_CONFIGURED: "ai.backgroundNotConfigured",
      AI_KEYS_DISABLED: "ai.keysDisabled",
      AI_ALL_KEYS_INVALID: "ai.allKeysInvalid",
      AI_KEYS_COOLING_DOWN: "ai.keysCoolingDown",
      AI_NO_USABLE_KEYS: "ai.noUsableKeys",
      AI_STREAM_FAILED: "ai.requestFailed",
      AI_PROFILE_NOT_AVAILABLE: "ai.profileUnavailable",
      AI_CHAT_ANSWER_BUSY: "ai.answerBusy",
      AI_CHAT_NOT_FOUND: "ai.chatNotFound",
      AI_CHAT_MESSAGE_NOT_FOUND: "ai.chatMessageNotFound",
    };
    for (const code of AI_ERROR_CODES) {
      assert.equal(aiErrorMessageKey(code), expected[code]);
    }
  });
});
