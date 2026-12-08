import assert from "node:assert/strict";
import test, { beforeEach, describe } from "node:test";

import {
  AUTO_RETRY_WINDOW_MS,
  MAX_AUTO_RETRIES,
  MAX_WAIT_MS,
  PASSING_KINDS,
  autoRetryPlan,
  failureSignature,
  mayAutoRetry,
  noteAutoRetry,
  resetAutoRetries,
} from "../src/utils/aiAutoRetry.ts";
import type { AiErrorCode } from "../src/utils/aiError.ts";
import type { AiFailure, AiServiceFailure } from "../src/utils/aiFailure.ts";

const NOW = 1_800_000_000_000;

function makeService(overrides: Partial<AiServiceFailure> = {}): AiServiceFailure {
  return {
    profileId: "p1",
    label: "Provider 1",
    provider: "deepseek",
    model: "deepseek-chat",
    site: "https://api.deepseek.com",
    kind: "rate_limit",
    status: 429,
    retryAt: NOW + 30_000,
    ...overrides,
  };
}

function makeFailure(services: AiServiceFailure[], overrides: Partial<AiFailure> = {}): AiFailure {
  return {
    kind: services[services.length - 1]?.kind ?? "network",
    code: null,
    services,
    ...overrides,
  };
}

beforeEach(() => {
  resetAutoRetries();
});

describe("exported constants", () => {
  test("PASSING_KINDS, MAX_WAIT_MS, MAX_AUTO_RETRIES, and AUTO_RETRY_WINDOW_MS have expected values", () => {
    assert.deepEqual([...PASSING_KINDS], ["rate_limit", "provider_5xx", "timeout"]);
    assert.equal(PASSING_KINDS.has("network"), false);
    assert.equal(PASSING_KINDS.has("quota"), false);
    assert.equal(MAX_WAIT_MS, 600_000);
    assert.equal(MAX_AUTO_RETRIES, 3);
    assert.equal(AUTO_RETRY_WINDOW_MS, 600_000);
  });
});

describe("failureSignature", () => {
  test("returns code when present, kind when services are empty, and profile:kind pairs otherwise", () => {
    assert.equal(
      failureSignature({ kind: "code", code: "AI_STREAM_FAILED", services: [] }),
      "AI_STREAM_FAILED",
    );
    assert.equal(failureSignature({ kind: "timeout", code: null, services: [] }), "timeout");
    assert.equal(
      failureSignature(
        makeFailure([
          makeService({ profileId: "a", kind: "rate_limit", retryAt: NOW + 1_000, status: 429 }),
          makeService({ profileId: "b", kind: "provider_5xx", retryAt: NOW + 99_000, status: 503 }),
        ]),
      ),
      "a:rate_limit|b:provider_5xx",
    );
  });

  test("ignores timing/metadata differences and preserves service order", () => {
    const first = failureSignature(
      makeFailure([makeService({ profileId: "a", kind: "rate_limit", retryAt: NOW, label: "A", model: "m1" })]),
    );
    const second = failureSignature(
      makeFailure([makeService({ profileId: "a", kind: "rate_limit", retryAt: null, label: "B", model: "m2" })]),
    );
    assert.equal(first, second);

    const ab = failureSignature(makeFailure([makeService({ profileId: "a" }), makeService({ profileId: "b" })]));
    const ba = failureSignature(makeFailure([makeService({ profileId: "b" }), makeService({ profileId: "a" })]));
    assert.notEqual(ab, ba);
    assert.equal(ab, "p1:rate_limit|p1:rate_limit".replace("p1", "a").replace("p1", "b"));
  });

  test("handles boundary and exceptional fields", () => {
    // code takes precedence even when services are present.
    assert.equal(
      failureSignature(makeFailure([makeService()], { code: "AI_KEYS_COOLING_DOWN" })),
      "AI_KEYS_COOLING_DOWN",
    );
    // Empty string code (runtime cast) is falsy and falls back to services/kind.
    assert.equal(
      failureSignature({ kind: "timeout", code: "" as AiErrorCode, services: [] }),
      "timeout",
    );
    assert.equal(failureSignature({ kind: "", code: null, services: [] }), "");
    assert.equal(failureSignature(makeFailure([makeService({ profileId: "", kind: "" })])), ":");
  });
});

describe("autoRetryPlan", () => {
  test("schedules timed retry for passing kinds and ignores non-passing kinds", () => {
    for (const kind of PASSING_KINDS) {
      const plan = autoRetryPlan(makeFailure([makeService({ profileId: "s1", kind, retryAt: NOW + 15_000 })]), {
        now: NOW,
        deviceOnline: true,
      });
      assert.deepEqual(plan, { type: "at", at: NOW + 15_000, profileIds: ["s1"] });
    }

    for (const kind of ["quota", "auth", "credential_invalid", "key_missing", "model_not_found", "network", "request"]) {
      const plan = autoRetryPlan(makeFailure([makeService({ kind, retryAt: NOW + 15_000 })]), {
        now: NOW,
        deviceOnline: true,
      });
      assert.equal(plan, null, kind);
    }
  });

  test("selects earliest passing retryAt and collects only passing non-null profileIds", () => {
    const plan = autoRetryPlan(
      makeFailure([
        makeService({ profileId: "quota-svc", kind: "quota", retryAt: NOW + 5_000 }),
        makeService({ profileId: "null-passing", kind: "timeout", retryAt: null }),
        makeService({ profileId: "slow-passing", kind: "rate_limit", retryAt: NOW + 40_000 }),
        makeService({ profileId: "fast-passing", kind: "provider_5xx", retryAt: NOW + 12_000 }),
      ]),
      { now: NOW, deviceOnline: true },
    );
    assert.deepEqual(plan, {
      type: "at",
      at: NOW + 12_000,
      profileIds: ["slow-passing", "fast-passing"],
    });
  });

  test("enforces MIN_WAIT_MS (2000), STALE_MS (5000), and MAX_WAIT_MS (600000) boundaries", () => {
    // At STALE_MS boundary (now - 5000): not stale, clamped up to now + 2000.
    assert.deepEqual(
      autoRetryPlan(makeFailure([makeService({ retryAt: NOW - 5_000 })]), { now: NOW, deviceOnline: true }),
      { type: "at", at: NOW + 2_000, profileIds: ["p1"] },
    );
    // Past STALE_MS boundary (now - 5001): stale -> null.
    assert.equal(
      autoRetryPlan(makeFailure([makeService({ retryAt: NOW - 5_001 })]), { now: NOW, deviceOnline: true }),
      null,
    );

    // MIN_WAIT_MS boundary: 1999 clamps to 2000; 2000 stays 2000; 2001 stays 2001.
    assert.deepEqual(
      autoRetryPlan(makeFailure([makeService({ retryAt: NOW + 1_999 })]), { now: NOW, deviceOnline: true }),
      { type: "at", at: NOW + 2_000, profileIds: ["p1"] },
    );
    assert.deepEqual(
      autoRetryPlan(makeFailure([makeService({ retryAt: NOW + 2_000 })]), { now: NOW, deviceOnline: true }),
      { type: "at", at: NOW + 2_000, profileIds: ["p1"] },
    );
    assert.deepEqual(
      autoRetryPlan(makeFailure([makeService({ retryAt: NOW + 2_001 })]), { now: NOW, deviceOnline: true }),
      { type: "at", at: NOW + 2_001, profileIds: ["p1"] },
    );

    // MAX_WAIT_MS boundary: exact MAX_WAIT_MS succeeds; +1 ms returns null.
    assert.deepEqual(
      autoRetryPlan(makeFailure([makeService({ retryAt: NOW + MAX_WAIT_MS })]), { now: NOW, deviceOnline: true }),
      { type: "at", at: NOW + MAX_WAIT_MS, profileIds: ["p1"] },
    );
    assert.equal(
      autoRetryPlan(makeFailure([makeService({ retryAt: NOW + MAX_WAIT_MS + 1 })]), { now: NOW, deviceOnline: true }),
      null,
    );
  });

  test("handles offline network failures and mixed/dueTimes edge cases", () => {
    // Offline + all network + fresh retryAt -> online plan.
    assert.deepEqual(
      autoRetryPlan(
        makeFailure([
          makeService({ profileId: "a", kind: "network", retryAt: NOW + 10_000 }),
          makeService({ profileId: "b", kind: "network", retryAt: null }),
        ]),
        { now: NOW, deviceOnline: false },
      ),
      { type: "online" },
    );
    // Offline + all network + no non-null retryAt (or stale retryAt) hits dueTimes guard and returns null.
    assert.equal(
      autoRetryPlan(makeFailure([makeService({ kind: "network", retryAt: null })]), {
        now: NOW,
        deviceOnline: false,
      }),
      null,
    );
    assert.equal(
      autoRetryPlan(makeFailure([makeService({ kind: "network", retryAt: NOW - 5_001 })]), {
        now: NOW,
        deviceOnline: false,
      }),
      null,
    );
    // Offline + mixed network and passing failure -> falls through to timed plan.
    assert.deepEqual(
      autoRetryPlan(
        makeFailure([
          makeService({ profileId: "net", kind: "network", retryAt: NOW + 10_000 }),
          makeService({ profileId: "rl", kind: "rate_limit", retryAt: NOW + 10_000 }),
        ]),
        { now: NOW, deviceOnline: false },
      ),
      { type: "at", at: NOW + 10_000, profileIds: ["rl"] },
    );
    // Non-passing service's fresh retryAt keeps dueTimes non-stale for a stale passing service.
    assert.deepEqual(
      autoRetryPlan(
        makeFailure([
          makeService({ profileId: "q", kind: "quota", retryAt: NOW + 30_000 }),
          makeService({ profileId: "rl", kind: "rate_limit", retryAt: NOW - 10_000 }),
        ]),
        { now: NOW, deviceOnline: true },
      ),
      { type: "at", at: NOW + 2_000, profileIds: ["rl"] },
    );
    // One passing service past MAX_WAIT_MS still matches if another passing service is within MAX_WAIT_MS.
    assert.deepEqual(
      autoRetryPlan(
        makeFailure([
          makeService({ profileId: "far", kind: "rate_limit", retryAt: NOW + MAX_WAIT_MS + 60_000 }),
          makeService({ profileId: "near", kind: "timeout", retryAt: NOW + 5_000 }),
        ]),
        { now: NOW, deviceOnline: true },
      ),
      { type: "at", at: NOW + 5_000, profileIds: ["far", "near"] },
    );
  });

  test("returns null or propagates NaN for exceptional inputs", () => {
    assert.equal(
      autoRetryPlan(makeFailure([makeService()], { code: "AI_STREAM_FAILED" }), { now: NOW, deviceOnline: true }),
      null,
    );
    assert.equal(autoRetryPlan({ kind: "rate_limit", code: null, services: [] }, { now: NOW, deviceOnline: true }), null);
    assert.equal(
      autoRetryPlan(makeFailure([makeService({ retryAt: null })]), { now: NOW, deviceOnline: true }),
      null,
    );

    const nanPlan = autoRetryPlan(makeFailure([makeService({ retryAt: Number.NaN })]), {
      now: NOW,
      deviceOnline: true,
    });
    assert.equal(nanPlan?.type, "at");
    if (nanPlan?.type === "at") {
      assert.equal(Number.isNaN(nanPlan.at), true);
      assert.deepEqual(nanPlan.profileIds, ["p1"]);
    }
  });
});

describe("mayAutoRetry / noteAutoRetry / resetAutoRetries", () => {
  test("enforces MAX_AUTO_RETRIES within window and isolates signatures", () => {
    assert.equal(mayAutoRetry("sig-a", NOW), true);
    noteAutoRetry("sig-a", NOW);
    assert.equal(mayAutoRetry("sig-a", NOW + 1_000), true);
    noteAutoRetry("sig-a", NOW + 1_000);
    assert.equal(mayAutoRetry("sig-a", NOW + 2_000), true);
    noteAutoRetry("sig-a", NOW + 2_000);

    assert.equal(mayAutoRetry("sig-a", NOW + 3_000), false);
    assert.equal(mayAutoRetry("sig-b", NOW + 3_000), true);

    resetAutoRetries();
    assert.equal(mayAutoRetry("sig-a", NOW + 3_000), true);
  });

  test("expires retries strictly at AUTO_RETRY_WINDOW_MS and supports sliding window", () => {
    noteAutoRetry("sig", NOW);
    noteAutoRetry("sig", NOW + 100_000);
    noteAutoRetry("sig", NOW + 200_000);

    // 1 ms before the first entry expires: still blocked.
    assert.equal(mayAutoRetry("sig", NOW + AUTO_RETRY_WINDOW_MS - 1), false);
    // Exactly AUTO_RETRY_WINDOW_MS after first entry: first entry expires, 2 remain.
    assert.equal(mayAutoRetry("sig", NOW + AUTO_RETRY_WINDOW_MS), true);

    noteAutoRetry("sig", NOW + AUTO_RETRY_WINDOW_MS);
    assert.equal(mayAutoRetry("sig", NOW + AUTO_RETRY_WINDOW_MS + 1), false);
  });

  test("handles clock regression, empty signatures, and NaN timestamps", () => {
    noteAutoRetry("clock", NOW + 50_000);
    noteAutoRetry("clock", NOW + 50_000);
    noteAutoRetry("clock", NOW + 50_000);
    // Negative (now - at) is still < AUTO_RETRY_WINDOW_MS, so future timestamps remain counted.
    assert.equal(mayAutoRetry("clock", NOW), false);

    // Empty signature is tracked normally.
    noteAutoRetry("", NOW);
    noteAutoRetry("", NOW);
    noteAutoRetry("", NOW);
    assert.equal(mayAutoRetry("", NOW + 1), false);

    // NaN timestamp fails the `< AUTO_RETRY_WINDOW_MS` check and clears prior entries.
    assert.equal(mayAutoRetry("clock", Number.NaN), true);
    assert.equal(mayAutoRetry("clock", NOW), true);
  });
});
