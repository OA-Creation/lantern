import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  authenticatesWithoutKeys,
  bookCostYuan,
  deriveIndexOptimizeProgress,
  estimateLibraryIndexCost,
  hasUsableContextLineCredential,
  isLocalEndpoint,
  isLocalProfile,
  LIBRARY_INDEX_JOBS_WITH_CONTEXT,
  LIBRARY_INDEX_JOBS_WITHOUT_CONTEXT,
  profilesNeedingCredentialCheck,
  resolveContextLineBackground,
  shouldNudgeBackgroundModel,
  type ContextLineCredentialCandidate,
  type ContextLineProfileCandidate,
} from "../src/components/settings/auto-analysis-cost.ts";

const readRepo = (path: string) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

function profile(overrides: Partial<ContextLineProfileCandidate>): ContextLineProfileCandidate {
  return {
    id: "p1",
    provider: "openai",
    base_url: "https://api.openai.com/v1",
    model: "gpt-6-luna",
    enabled: true,
    priority: 0,
    ...overrides,
  };
}

test("isLocalEndpoint matches loopback hosts and rejects lookalikes", () => {
  assert.equal(isLocalEndpoint("http://localhost:11434/v1"), true);
  assert.equal(isLocalEndpoint("http://LOCALHOST/v1"), true);
  assert.equal(isLocalEndpoint("http://127.0.0.1:8080/v1"), true);
  assert.equal(isLocalEndpoint("http://[::1]:1234/v1"), true);
  assert.equal(isLocalEndpoint("https://api.openai.com/v1"), false);
  assert.equal(isLocalEndpoint("https://localhost.example.com/v1"), false);
  assert.equal(isLocalEndpoint("http://127.0.0.10:8080/v1"), false);
  assert.equal(isLocalEndpoint(""), false);
  assert.equal(isLocalEndpoint(null), false);
});

test("isLocalProfile recognises ollama, lmstudio, and loopback custom endpoints", () => {
  assert.equal(isLocalProfile(profile({ provider: "ollama", base_url: null })), true);
  assert.equal(isLocalProfile(profile({ provider: "lmstudio", base_url: null })), true);
  assert.equal(isLocalProfile(profile({ provider: "custom", base_url: "http://127.0.0.1:8093/v1" })), true);
  assert.equal(isLocalProfile(profile({ provider: "openai", base_url: "https://api.openai.com" })), false);
  assert.equal(isLocalProfile(profile({ provider: "deepseek", base_url: "https://api.deepseek.com" })), false);
});

test("resolveContextLineBackground mirrors router::resolve_context_line_profile", () => {
  const cloud = profile({ id: "cloud", provider: "openai", model: "gpt-6-luna", priority: 0 });
  const local = profile({ id: "local", provider: "ollama", base_url: "http://127.0.0.1:11434", model: "qwen3:8b", priority: 1 });

  // Cloud-only with no explicit background choice waits instead of falling back to main chat.
  assert.equal(resolveContextLineBackground([cloud], undefined).kind, "needs_choice");
  assert.equal(resolveContextLineBackground([cloud], "").kind, "needs_choice");

  // Adding an enabled local model (even at lower priority) auto-picks it for context lines.
  const autoLocal = resolveContextLineBackground([cloud, local], undefined);
  assert.equal(autoLocal.kind, "auto_local");
  assert.equal(autoLocal.local, true);
  assert.equal(autoLocal.profile.id, "local");

  // Disabling the local model returns to waiting for a background choice.
  const disabledLocal = { ...local, enabled: false };
  assert.equal(resolveContextLineBackground([cloud, disabledLocal], undefined).kind, "needs_choice");

  // Explicit choice always wins (even if disabled, backend returns AI_PROFILE_NOT_AVAILABLE, not NOT_CONFIGURED).
  const explicitDisabled = resolveContextLineBackground([{ ...cloud, enabled: false }, local], "cloud");
  assert.equal(explicitDisabled.kind, "explicit");
  assert.equal(explicitDisabled.local, false);

  // Explicit local choice stays local.
  const explicitLocal = resolveContextLineBackground([cloud, local], "local");
  assert.equal(explicitLocal.kind, "explicit");
  assert.equal(explicitLocal.local, true);

  // No enabled profiles at all -> no_profiles.
  assert.equal(resolveContextLineBackground([], undefined).kind, "no_profiles");
  assert.equal(resolveContextLineBackground([{ ...cloud, enabled: false }], undefined).kind, "no_profiles");
});

test("resolveContextLineBackground enforces credential check on non-keyless local endpoints", () => {
  const cloud = profile({ id: "cloud", provider: "openai", auth_mode: "api_key", model: "gpt-6-luna", priority: 0 });
  const localCustom = profile({
    id: "local-custom",
    provider: "custom",
    auth_mode: "api_key",
    base_url: "http://127.0.0.1:8080/v1",
    model: "qwen3-8b",
    priority: 1,
  });
  const ollama = profile({ id: "ollama", provider: "ollama", auth_mode: "api_key", base_url: null, priority: 2 });

  assert.equal(authenticatesWithoutKeys(ollama), true);
  assert.equal(authenticatesWithoutKeys(localCustom), false);
  assert.equal(authenticatesWithoutKeys(profile({ provider: "openai", auth_mode: "oauth" })), true);
  assert.deepEqual(
    profilesNeedingCredentialCheck([cloud, localCustom, ollama]).map((p) => p.id),
    ["local-custom"],
  );

  // Without credentials (or only disabled/invalid ones), a custom loopback profile cannot auto-pick -> cloud needs_choice.
  const invalidOnly: ContextLineCredentialCandidate[] = [
    { profile_id: "local-custom", enabled: false, state: "valid" },
    { profile_id: "local-custom", enabled: true, state: "invalid" },
  ];
  assert.equal(hasUsableContextLineCredential(localCustom, []), false);
  assert.equal(hasUsableContextLineCredential(localCustom, invalidOnly), false);
  assert.equal(resolveContextLineBackground([cloud, localCustom], undefined, []).kind, "needs_choice");
  assert.equal(resolveContextLineBackground([cloud, localCustom], undefined, invalidOnly).kind, "needs_choice");
  assert.equal(
    shouldNudgeBackgroundModel({
      profiles: [cloud, localCustom],
      backgroundProfileId: undefined,
      contextLinesEnabled: true,
      credentials: invalidOnly,
    }),
    true,
  );

  // With an enabled non-invalid credential, custom loopback auto-picks cleanly -> free local.
  const usable: ContextLineCredentialCandidate[] = [
    { profile_id: "local-custom", enabled: true, state: "untested" },
  ];
  const autoCustom = resolveContextLineBackground([cloud, localCustom], undefined, usable);
  assert.equal(autoCustom.kind, "auto_local");
  assert.equal(autoCustom.profile?.id, "local-custom");
  assert.deepEqual(
    estimateLibraryIndexCost({
      bookCount: 3,
      profiles: [cloud, localCustom],
      backgroundProfileId: undefined,
      contextLinesEnabled: true,
      credentials: usable,
    }),
    { kind: "local", bookCount: 3 },
  );

  // Only a credential-less custom loopback profile (no cloud profiles) -> no_profiles, never shows cloud nudge.
  assert.equal(resolveContextLineBackground([localCustom], undefined, []).kind, "no_profiles");
});

test("shouldNudgeBackgroundModel only prompts when cloud-only, unset, loaded, and enabled", () => {
  const cloud = profile({ id: "cloud" });
  const local = profile({ id: "local", provider: "ollama", base_url: "http://localhost:11434" });

  assert.equal(shouldNudgeBackgroundModel({ profiles: null, backgroundProfileId: undefined, contextLinesEnabled: true }), false);
  assert.equal(shouldNudgeBackgroundModel({ profiles: [cloud], backgroundProfileId: undefined, contextLinesEnabled: true }), true);
  assert.equal(shouldNudgeBackgroundModel({ profiles: [cloud], backgroundProfileId: undefined, contextLinesEnabled: false }), false);
  assert.equal(shouldNudgeBackgroundModel({ profiles: [cloud], backgroundProfileId: "cloud", contextLinesEnabled: true }), false);
  assert.equal(shouldNudgeBackgroundModel({ profiles: [cloud, local], backgroundProfileId: undefined, contextLinesEnabled: true }), false);
  assert.equal(shouldNudgeBackgroundModel({ profiles: [], backgroundProfileId: undefined, contextLinesEnabled: true }), false);
});

test("estimateLibraryIndexCost covers local free, known cloud yuan, unknown cloud tokens, and unset cloud", () => {
  const luna = profile({ id: "luna", provider: "openai", model: "gpt-6-luna" });
  const unknown = profile({ id: "qwen", provider: "custom", base_url: "https://relay.example.com/v1", model: "qwen-max" });
  const ollama = profile({ id: "ollama", provider: "ollama", base_url: "http://127.0.0.1:11434", model: "qwen3:8b" });

  // Zero pending books -> nothing to show.
  assert.equal(
    estimateLibraryIndexCost({ bookCount: 0, profiles: [luna], backgroundProfileId: "luna", contextLinesEnabled: true }),
    null,
  );

  // Explicit local or auto-local -> free (runs locally).
  assert.deepEqual(
    estimateLibraryIndexCost({ bookCount: 5, profiles: [luna, ollama], backgroundProfileId: "ollama", contextLinesEnabled: true }),
    { kind: "local", bookCount: 5 },
  );
  assert.deepEqual(
    estimateLibraryIndexCost({ bookCount: 3, profiles: [luna, ollama], backgroundProfileId: undefined, contextLinesEnabled: true }),
    { kind: "local", bookCount: 3 },
  );

  // Known cloud model -> scales linearly with book count and drops grounding_context when off.
  const withCtx = estimateLibraryIndexCost({ bookCount: 4, profiles: [luna], backgroundProfileId: "luna", contextLinesEnabled: true });
  const withoutCtx = estimateLibraryIndexCost({ bookCount: 4, profiles: [luna], backgroundProfileId: "luna", contextLinesEnabled: false });
  assert.equal(withCtx?.kind, "yuan");
  assert.equal(withoutCtx?.kind, "yuan");
  if (withCtx?.kind === "yuan" && withoutCtx?.kind === "yuan") {
    const expectedWith = bookCostYuan("gpt-6-luna", LIBRARY_INDEX_JOBS_WITH_CONTEXT)! * 4;
    const expectedWithout = bookCostYuan("gpt-6-luna", LIBRARY_INDEX_JOBS_WITHOUT_CONTEXT)! * 4;
    assert.ok(Math.abs(withCtx.yuan - expectedWith) < 1e-9);
    assert.ok(Math.abs(withoutCtx.yuan - expectedWithout) < 1e-9);
    assert.ok(withCtx.yuan > withoutCtx.yuan);
  }

  // Unknown cloud model -> token estimate.
  const tok = estimateLibraryIndexCost({ bookCount: 2, profiles: [unknown], backgroundProfileId: "qwen", contextLinesEnabled: true });
  assert.equal(tok?.kind, "tokens");
  if (tok?.kind === "tokens") {
    assert.ok(tok.tokens > 4_000_000);
    assert.equal(tok.model, "qwen-max");
  }

  // Cloud-only without background choice -> needs_background.
  assert.deepEqual(
    estimateLibraryIndexCost({ bookCount: 6, profiles: [luna], backgroundProfileId: undefined, contextLinesEnabled: true }),
    { kind: "needs_background", bookCount: 6 },
  );
});

test("P4 privacy and model copy in zh/en is calibrated and removes outdated claims", async () => {
  const [zhRaw, enRaw] = await Promise.all([
    readRepo("src/i18n/zh.json"),
    readRepo("src/i18n/en.json"),
  ]);
  const zh = JSON.parse(zhRaw) as Record<string, string>;
  const en = JSON.parse(enRaw) as Record<string, string>;

  // Whole-book sends disclosure + local stays on device.
  assert.match(zh["settings.autoAnalysis.job.grounding_context.sends"], /整本书正文.*按章节分批.*后台模型.*本地模型不出本机/);
  assert.match(en["settings.autoAnalysis.job.grounding_context.sends"], /whole book.*chapter by chapter.*background model.*local model never leaves/i);

  // Outdated "on import" and "chat model by priority" phrases are gone.
  for (const key of [
    "settings.autoAnalysis.job.grounding_context.what",
    "settings.autoAnalysis.job.grounding_context.offButManual",
    "settings.ai.contextLinesHint",
    "settings.ai.contextLinesDetail",
  ]) {
    assert.doesNotMatch(zh[key], /导入建索引|新导入的书|聊天模型|排好的优先级取第一个/);
    assert.doesNotMatch(en[key], /newly imported books|chat model|priority order/i);
  }

  // Local batch cost explicitly states free on device.
  assert.match(zh["settings.ai.batchCostLocal_other"], /免费（本机运行）/);
  assert.match(en["settings.ai.batchCostLocal_other"], /Free \(runs locally\)/);
});

test("deriveIndexOptimizeProgress tracks only running context/embed phases and clamps fraction", () => {
  assert.equal(deriveIndexOptimizeProgress(null), null);
  assert.equal(deriveIndexOptimizeProgress({ state: "done", phase: "context", done: 10, total: 10 }), null);
  assert.equal(deriveIndexOptimizeProgress({ state: "failed", phase: "embed", done: 5, total: 10 }), null);
  assert.equal(deriveIndexOptimizeProgress({ state: "cancelled", phase: "context", done: 5, total: 10 }), null);
  assert.equal(deriveIndexOptimizeProgress({ state: "running", phase: "chunk", done: 0, total: 0 }), null);
  assert.equal(deriveIndexOptimizeProgress({ state: "running", phase: "summarize", done: 2, total: 10 }), null);

  assert.deepEqual(
    deriveIndexOptimizeProgress({ state: "running", phase: "context", done: 120, total: 600 }),
    { phase: "context", done: 120, total: 600, fraction: 0.2 },
  );
  assert.deepEqual(
    deriveIndexOptimizeProgress({ state: "running", phase: "embed", done: 0, total: 0 }),
    { phase: "embed", done: 0, total: 0, fraction: null },
  );
  assert.deepEqual(
    deriveIndexOptimizeProgress({ state: "running", phase: "embed", done: 800, total: 600 }),
    { phase: "embed", done: 800, total: 600, fraction: 1 },
  );
});

test("AiPanel, AiPanelRetrievalStatus, and EmbeddingSettings wire progress bar, nudge, and batch cost", async () => {
  const [panel, status, embedding] = await Promise.all([
    readRepo("src/components/AiPanel.tsx"),
    readRepo("src/components/AiPanelRetrievalStatus.tsx"),
    readRepo("src/components/settings/EmbeddingSettings.tsx"),
  ]);

  assert.match(panel, /import AiPanelRetrievalStatus from "\.\/AiPanelRetrievalStatus"/);
  assert.match(panel, /<AiPanelRetrievalStatus active=\{active\} bookId=\{bookId\} onOpenIndex=\{\(\) => setIndexOpen\(true\)\} \/>/);

  assert.match(status, /listen<IndexProgress>\(`ai-index-progress-\$\{bookId\}`/);
  assert.match(status, /data-ai-index-progress=\{indexOptimize\.phase\}/);
  assert.match(status, /<ProgressBar/);
  assert.match(status, /data-ai-background-nudge=""/);
  assert.match(status, /openAiSettings\(\)/);

  assert.match(embedding, /data-context-lines-background-nudge=""/);
  assert.match(embedding, /openSettings\(\{ section: "services", view: "models" \}\)/);
  assert.match(embedding, /data-batch-cost-estimate=""/);
  assert.match(embedding, /estimateLibraryIndexCost\(/);
});
