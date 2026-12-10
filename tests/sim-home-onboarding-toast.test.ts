import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createInstance } from "i18next";
import {
  importFailureMessageKey,
  isAiConfigured,
} from "../src/components/onboarding/onboarding-state.ts";

const readRepoFile = (relPath: string) =>
  readFileSync(new URL(`../${relPath}`, import.meta.url), "utf8");

const enLocale = JSON.parse(readRepoFile("src/i18n/en.json")) as Record<string, string>;
const zhLocale = JSON.parse(readRepoFile("src/i18n/zh.json")) as Record<string, string>;

// ── B-P1-7: Onboarding card keeps step actions visible at standard laptop heights ──

test("B-P1-7: OnboardingCard pins every step footer to the bottom of the scroll viewport", () => {
  const card = readRepoFile("src/components/onboarding/OnboardingCard.tsx");
  assert.match(card, /flex shrink-0 items-center justify-between gap-3 border-b border-border-light/);
  assert.match(card, /min-h-0 flex-1 overflow-y-auto overflow-x-hidden/);
  assert.match(card, /\[&>div>\*:last-child\]:sticky/);
  assert.match(card, /\[&>div>\*:last-child\]:bottom-0/);
  assert.match(card, /\[&>div>\*:last-child\]:bg-bg-surface/);

  // Every step rendered inside OnboardingCard must end its root <div> with a
  // footer bar so the sticky selector always targets the action controls.
  for (const stepFile of [
    "src/components/onboarding/StepLevel.tsx",
    "src/components/onboarding/StepImport.tsx",
    "src/components/onboarding/StepAi.tsx",
    "src/components/onboarding/ReadingAidsStep.tsx",
  ]) {
    const src = readRepoFile(stepFile);
    assert.match(
      src,
      /<div className="mt-[56] flex [^"]*border-t border-border-light pt-4">[\s\S]*<\/div>\s*<\/div>\s*\);\s*\}/,
      `${stepFile} should keep its footer bar as the last child of its root container`,
    );
  }
});

// ── B-P1-8: Keyless local AI servers and OpenAI OAuth count as configured ──

test("B-P1-8: isAiConfigured recognizes enabled Ollama, LM Studio, and OpenAI OAuth without API keys", () => {
  // Enabled keyless local providers with no stored API credentials
  assert.equal(
    isAiConfigured(
      [{ id: "local-1", enabled: true, provider: "lmstudio", auth_mode: "api_key", base_url: "http://127.0.0.1:4891", model: "qwen2.5-7b", state: "active" }],
      [],
    ),
    true,
  );
  assert.equal(
    isAiConfigured(
      [{ id: "local-2", enabled: true, provider: "ollama", auth_mode: "api_key", base_url: null, model: "llama3.2", state: "active" }],
      [],
    ),
    true,
  );

  // Enabled OpenAI OAuth profile with no API key credentials
  assert.equal(
    isAiConfigured(
      [{ id: "oauth-1", enabled: true, provider: "openai", auth_mode: "oauth", model: "gpt-5", state: "active" }],
      [],
    ),
    true,
  );

  // Disabled keyless/OAuth profiles do not count
  assert.equal(
    isAiConfigured(
      [
        { id: "local-off", enabled: false, provider: "lmstudio", model: "qwen2.5-7b", state: "active" },
        { id: "oauth-off", enabled: false, provider: "openai", auth_mode: "oauth", model: "gpt-5", state: "active" },
      ],
      [],
    ),
    false,
  );

  // Half-configured local profile (no model picked yet) or invalid state does not count
  assert.equal(
    isAiConfigured(
      [{ id: "local-empty", enabled: true, provider: "ollama", model: "   ", state: "active" }],
      [],
    ),
    false,
  );
  assert.equal(
    isAiConfigured(
      [{ id: "oauth-bad", enabled: true, provider: "openai", auth_mode: "oauth", model: "gpt-5", state: "invalid" }],
      [],
    ),
    false,
  );

  // Non-OpenAI OAuth is rejected by router.rs and must not bypass credentials
  assert.equal(
    isAiConfigured(
      [{ id: "bad-oauth", enabled: true, provider: "deepseek", auth_mode: "oauth", model: "deepseek-chat", state: "active" }],
      [],
    ),
    false,
  );

  // Keyed cloud providers still require an enabled, non-invalid credential
  assert.equal(
    isAiConfigured(
      [{ id: "cloud-1", enabled: true, provider: "deepseek", auth_mode: "api_key", model: "deepseek-chat", state: "active" }],
      [],
    ),
    false,
  );
  assert.equal(
    isAiConfigured(
      [{ id: "cloud-1", enabled: true, provider: "deepseek", auth_mode: "api_key", model: "deepseek-chat", state: "active" }],
      [{ profile_id: "cloud-1", enabled: true, state: "active" }],
    ),
    true,
  );
});

// ── B-P1-9: Book import error codes map to localized copy instead of raw Rust codes ──

test("B-P1-9: importFailureMessageKey maps all book-import internal codes to localized en/zh copy", async () => {
  const mappedCodes = [
    "UNSUPPORTED_FORMAT",
    "INVALID_CONTAINER",
    "ENCODING_UNCERTAIN",
    "TEXT_FILE_TOO_LARGE",
    "TEXT_BOOK_TOO_LARGE",
    "EMPTY_BOOK",
    "BOOK_IMPORT_READ_FAILED",
    "BOOK_IMPORT_PATH_INVALID",
    "BOOK_FILE_PATH_INVALID",
  ] as const;

  const i18n = createInstance();
  await i18n.init({
    lng: "en",
    resources: {
      en: { translation: enLocale },
      zh: { translation: zhLocale },
    },
    interpolation: { escapeValue: false },
  });

  for (const code of mappedCodes) {
    const key = importFailureMessageKey(code);
    assert.ok(key, `expected a translation key for ${code}`);
    assert.ok(key in enLocale, `${key} missing from en.json`);
    assert.ok(key in zhLocale, `${key} missing from zh.json`);

    for (const lng of ["en", "zh"] as const) {
      const rendered = i18n.t(key, { lng, name: "corrupt-missing-container.epub" });
      assert.ok(rendered.includes("corrupt-missing-container.epub"), `${lng}:${key} should include filename`);
      assert.ok(!rendered.includes(code), `${lng}:${key} must not leak raw error code ${code}`);
    }
  }

  assert.equal(importFailureMessageKey("Something unexpected"), null);

  // Both Home and OnboardingCard route single-file failures through this mapper.
  assert.match(readRepoFile("src/pages/Home.tsx"), /importFailureMessageKey\(failure\.error\)/);
  assert.match(readRepoFile("src/components/onboarding/OnboardingCard.tsx"), /importFailureMessageKey\(failure\.error\)/);
});

// ── B-P1-10: Coverless placeholder wraps and clamps unbreakable titles ──

test("B-P1-10: BookGrid placeholder cover constrains long unbreakable titles inside the cover box", () => {
  const grid = readRepoFile("src/components/BookGrid.tsx");
  const coverSection = grid.slice(grid.indexOf("function CoverImage"), grid.indexOf("let shelfEntranceSpent"));
  assert.match(coverSection, /overflow-hidden/);
  assert.match(coverSection, /max-w-full/);
  assert.match(coverSection, /break-words/);
  assert.match(coverSection, /\[overflow-wrap:anywhere\]/);
  assert.match(coverSection, /line-clamp-4/);
  assert.match(coverSection, /text-center/);
});

// ── B-P2-2: Default saved toast resolves in the active language after switching locale ──

test("B-P2-2: Settings saved toast resolves dynamically after a live interface language switch", async () => {
  const modal = readRepoFile("src/components/SettingsModal.tsx");
  const general = readRepoFile("src/components/settings/GeneralSettings.tsx");

  // SettingsModal must keep default toast message as `null` until render time
  // rather than capturing `t("settings.saved")` in a stale closure default.
  assert.doesNotMatch(modal, /showSavedToast\s*=\s*\(\s*msg\s*=\s*t\("settings\.saved"\)/);
  assert.match(modal, /useState<string \| null>\(null\)/);
  const dynamicToastRenders = modal.match(/<Toast>\{toastMessage \?\? t\("settings\.saved"\)\}<\/Toast>/g) ?? [];
  assert.equal(dynamicToastRenders.length, 2, "both narrow and desktop SettingsModal layouts should resolve default toast dynamically");

  // GeneralSettings language switch relies on the default (undefined) toast
  // message and reads `i18n.t(...)` on failure rather than a stale `t`.
  assert.match(general, /i18n\.t\("readerSettings\.scope\.actionFailed"\)/);
  assert.match(general, /persist\("language",\s*lang,\s*async \(\) => \{[\s\S]*await i18n\.changeLanguage\(lang\);[\s\S]*\}\);/);

  // Simulate the exact async closure sequence: capture `showSavedToast` while
  // in zh, switch i18n to en, then fire the callback and render the toast.
  const i18n = createInstance();
  await i18n.init({
    lng: "zh",
    resources: {
      en: { translation: enLocale },
      zh: { translation: zhLocale },
    },
  });

  let toastState: string | null = null;
  const capturedShowSavedToast = (msg?: string) => {
    toastState = msg ?? null;
  };
  const renderToastText = () => toastState ?? i18n.t("settings.saved");

  await i18n.changeLanguage("en");
  capturedShowSavedToast(undefined);
  assert.equal(renderToastText(), enLocale["settings.saved"]);

  await i18n.changeLanguage("zh");
  capturedShowSavedToast(undefined);
  assert.equal(renderToastText(), zhLocale["settings.saved"]);

  // Custom messages still pass through verbatim.
  capturedShowSavedToast(i18n.t("settings.onboarding.replayed"));
  assert.equal(renderToastText(), zhLocale["settings.onboarding.replayed"]);
});
