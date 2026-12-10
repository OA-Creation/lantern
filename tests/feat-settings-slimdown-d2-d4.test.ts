import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import {
  DISCUSSION_TURN,
  LOOKUP,
  cheapestModel,
  estimateYuan,
} from "../src/components/settings/ai-prices.ts";
import { AI_ROLES, ROLE_SETTING_KEY } from "../src/components/settings/ai-roles.ts";
import { roleRoute } from "../src/components/settings/role-route.ts";

function extractFunctions(
  file: string,
  names: readonly string[],
  globals: Record<string, unknown> = {},
): Record<string, (...args: never[]) => unknown> {
  const source = readFileSync(file, "utf8");
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const snippets: string[] = [];
  const wanted = new Set(names);

  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name && wanted.has(node.name.text)) {
      snippets.push(node.getText(tree).replace(/^export\s+/, ""));
    } else if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && wanted.has(decl.name.text)) {
          snippets.push(node.getText(tree).replace(/^export\s+/, ""));
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);

  const code = `${snippets.join("\n")}\n({ ${names.join(", ")} });`;
  const transpiled = ts.transpile(code, { target: ts.ScriptTarget.ES2022 });
  const raw = runInNewContext(transpiled, globals) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    out[key] = typeof value === "function"
      ? (...args: unknown[]) => {
          const result = (value as (...a: unknown[]) => unknown)(...args);
          return result && typeof result === "object" ? JSON.parse(JSON.stringify(result)) : result;
        }
      : value;
  }
  return out as Record<string, (...args: never[]) => unknown>;
}

const aiRoleHelpers = extractFunctions(
  "src/components/settings/AiRoleRows.tsx",
  ["AI_ROLES_MANUAL_KEY", "recommendedRoleAssignment", "autoAssignRoleUpdates", "hasRoleNeedingAttention"],
  {
    AI_ROLES,
    ROLE_SETTING_KEY,
    DISCUSSION_TURN,
    LOOKUP,
    cheapestModel,
    estimateYuan,
    roleRoute,
  },
) as unknown as {
  AI_ROLES_MANUAL_KEY: string;
  recommendedRoleAssignment: (
    usable: readonly { id: string; model: string; priority: number }[],
  ) => { discussion: string; lookup: string; background: string } | null;
  autoAssignRoleUpdates: (input: {
    profiles: readonly { id: string; model: string; priority: number }[];
    usable: readonly { id: string; model: string; priority: number }[];
    settings: Record<string, string | undefined>;
  }) => Record<string, string>;
  hasRoleNeedingAttention: (
    route: ReturnType<typeof roleRoute<{ id: string; model: string; priority: number }>>,
  ) => boolean;
};

const embeddingHelpers = extractFunctions(
  "src/components/settings/EmbeddingSettings.tsx",
  ["PROVIDER_DEFAULT_BASE_URL", "compatEmbeddingEndpoint", "findReusableEmbeddingSource", "resolveEmbeddingBannerMode"],
) as unknown as {
  compatEmbeddingEndpoint: (baseUrl: string) => string;
  findReusableEmbeddingSource: (
    profiles: readonly {
      id: string;
      label: string;
      provider: string;
      auth_mode: string;
      base_url: string | null;
      model: string;
      enabled: boolean;
      priority: number;
    }[],
  ) => {
    profileId: string;
    provider: string;
    label: string;
    baseUrl: string | null;
    endpoint: string;
    suggestedModel: string;
    keyless: boolean;
    autoKeyReuse: boolean;
  } | null;
  resolveEmbeddingBannerMode: (input: {
    configuredExplicitly: boolean;
    available: boolean;
    reusable: unknown;
  }) => "reusing" | "offer_reuse" | "explicit_ready" | "manual";
};

test("D2: MarkerStyleSettings removes WordFormsManager UI while preserving automatic forms scope", () => {
  const markerSource = readFileSync("src/components/settings/MarkerStyleSettings.tsx", "utf8");
  assert.doesNotMatch(markerSource, /WordFormsManager/);
  assert.doesNotMatch(markerSource, /wordFormsOpen/);
  assert.match(markerSource, /value:\s*"forms"/);
  assert.match(markerSource, /settings\.tools\.markers\.sameWordForms/);

  const managerSource = readFileSync("src/components/settings/WordFormsManager.tsx", "utf8");
  assert.match(managerSource, /export interface WordFormsEntry/);
  assert.match(managerSource, /export default function WordFormsManager/);
  assert.match(managerSource, /return null;/);
  assert.doesNotMatch(managerSource, /ai_word_forms|list_word_forms|set_word_forms/);
});

test("D4a: recommendedRoleAssignment mirrors onboarding cheap/strong split", () => {
  assert.equal(aiRoleHelpers.recommendedRoleAssignment([]), null);

  assert.deepEqual(
    aiRoleHelpers.recommendedRoleAssignment([{ id: "p1", model: "claude-sonnet-5-5", priority: 0 }]),
    { discussion: "p1", lookup: "", background: "p1" },
  );

  assert.deepEqual(
    aiRoleHelpers.recommendedRoleAssignment([
      { id: "strong", model: "gpt-6.2-sol", priority: 0 },
      { id: "mid", model: "deepseek-flash", priority: 1 },
      { id: "cheap", model: "gpt-6-luna", priority: 2 },
    ]),
    { discussion: "strong", lookup: "cheap", background: "cheap" },
  );

  // Unpriced models fall back cleanly without throwing.
  assert.deepEqual(
    aiRoleHelpers.recommendedRoleAssignment([
      { id: "local-a", model: "qwen3.5-custom", priority: 0 },
      { id: "local-b", model: "llama-custom", priority: 1 },
    ]),
    { discussion: "local-b", lookup: "local-a", background: "local-a" },
  );
});

test("D4a: autoAssignRoleUpdates populates fresh roles, upgrades unlocked single-model setup, and respects locks", () => {
  const strong = { id: "strong", model: "claude-sonnet-5-5", priority: 0 };
  const cheap = { id: "cheap", model: "gpt-6-luna", priority: 1 };

  // Fresh first model added: discussion and background become ready immediately; lookup follows discussion.
  assert.deepEqual(
    aiRoleHelpers.autoAssignRoleUpdates({
      profiles: [strong],
      usable: [strong],
      settings: {},
    }),
    {
      ai_reading_profile_id: "strong",
      ai_background_profile_id: "strong",
    },
  );

  // Respects ai_background_card_dismissed when user explicitly declined background work.
  assert.deepEqual(
    aiRoleHelpers.autoAssignRoleUpdates({
      profiles: [strong],
      usable: [strong],
      settings: { ai_background_card_dismissed: "true" },
    }),
    {
      ai_reading_profile_id: "strong",
    },
  );

  // Second model added while unlocked: automatically splits strong discussion + cheap lookup/background.
  assert.deepEqual(
    aiRoleHelpers.autoAssignRoleUpdates({
      profiles: [strong, cheap],
      usable: [strong, cheap],
      settings: {
        ai_reading_profile_id: "strong",
        ai_lookup_profile_id: "",
        ai_background_profile_id: "strong",
      },
    }),
    {
      ai_lookup_profile_id: "cheap",
      ai_background_profile_id: "cheap",
    },
  );

  // Manually locked roles are preserved when adding a new model.
  assert.deepEqual(
    aiRoleHelpers.autoAssignRoleUpdates({
      profiles: [strong, cheap],
      usable: [strong, cheap],
      settings: {
        ai_roles_manual: "true",
        ai_reading_profile_id: "strong",
        ai_lookup_profile_id: "strong",
        ai_background_profile_id: "strong",
      },
    }),
    {},
  );

  // Even when locked, a deleted profile reference is repaired.
  assert.deepEqual(
    aiRoleHelpers.autoAssignRoleUpdates({
      profiles: [strong, cheap],
      usable: [strong, cheap],
      settings: {
        ai_roles_manual: "true",
        ai_reading_profile_id: "strong",
        ai_lookup_profile_id: "deleted-id",
        ai_background_profile_id: "cheap",
      },
    }),
    {
      ai_lookup_profile_id: "cheap",
    },
  );

  // Existing pre-update multi-model split without manual flag is preserved.
  const other = { id: "other", model: "deepseek-flash", priority: 2 };
  assert.deepEqual(
    aiRoleHelpers.autoAssignRoleUpdates({
      profiles: [strong, cheap, other],
      usable: [strong, cheap, other],
      settings: {
        ai_reading_profile_id: "other",
        ai_lookup_profile_id: "strong",
        ai_background_profile_id: "strong",
      },
    }),
    {},
  );
});

test("D4a: hasRoleNeedingAttention expands disclosure only when a role points at an unusable or deleted model", () => {
  const a = { id: "a", model: "claude-sonnet-5-5", priority: 0 };
  const b = { id: "b", model: "gpt-6-luna", priority: 1 };

  const healthy = roleRoute({
    profiles: [a, b],
    usable: [a, b],
    settings: { ai_reading_profile_id: "a", ai_lookup_profile_id: "", ai_background_profile_id: "b" },
  });
  assert.equal(aiRoleHelpers.hasRoleNeedingAttention(healthy), false);

  const deletedChoice = roleRoute({
    profiles: [a],
    usable: [a],
    settings: { ai_reading_profile_id: "a", ai_background_profile_id: "gone" },
  });
  assert.equal(aiRoleHelpers.hasRoleNeedingAttention(deletedChoice), true);

  const unusableHere = roleRoute({
    profiles: [a, b],
    usable: [a],
    settings: { ai_reading_profile_id: "a", ai_lookup_profile_id: "b", ai_background_profile_id: "a" },
  });
  assert.equal(aiRoleHelpers.hasRoleNeedingAttention(unusableHere), true);

  const roleRowsSource = readFileSync("src/components/settings/AiRoleRows.tsx", "utf8");
  assert.match(roleRowsSource, /<details[\s\S]*open=\{open\}/);
  assert.match(roleRowsSource, /<DisclosureSummary/);
  assert.match(roleRowsSource, /takeSettingsFocus\("ai-role-lookup"\)/);

  const aiSettingsSource = readFileSync("src/components/settings/AiSettings.tsx", "utf8");
  assert.match(aiSettingsSource, /autoAssignRoles/);
  assert.match(aiSettingsSource, /AI_ROLES_MANUAL_KEY/);
});

test("D4b: compatEmbeddingEndpoint normalizes chat/base URLs to OpenAI-compatible embeddings endpoints", () => {
  assert.equal(embeddingHelpers.compatEmbeddingEndpoint("https://api.openai.com"), "https://api.openai.com/v1/embeddings");
  assert.equal(embeddingHelpers.compatEmbeddingEndpoint("http://localhost:11434/"), "http://localhost:11434/v1/embeddings");
  assert.equal(embeddingHelpers.compatEmbeddingEndpoint("https://relay.example/v1"), "https://relay.example/v1/embeddings");
  assert.equal(
    embeddingHelpers.compatEmbeddingEndpoint("https://relay.example/v1/chat/completions"),
    "https://relay.example/v1/embeddings",
  );
  assert.equal(
    embeddingHelpers.compatEmbeddingEndpoint("https://relay.example/v2/responses"),
    "https://relay.example/v2/embeddings",
  );
  assert.equal(
    embeddingHelpers.compatEmbeddingEndpoint("https://relay.example/v1/embeddings"),
    "https://relay.example/v1/embeddings",
  );
});

test("D4b: findReusableEmbeddingSource selects highest-priority compatible OpenAI/Custom/Ollama/LM Studio profile", () => {
  assert.equal(
    embeddingHelpers.findReusableEmbeddingSource([
      { id: "c1", label: "Anthropic", provider: "anthropic", auth_mode: "api_key", base_url: null, model: "claude-sonnet-5-5", enabled: true, priority: 0 },
      { id: "o1", label: "ChatGPT", provider: "openai", auth_mode: "oauth", base_url: null, model: "gpt-6", enabled: true, priority: 1 },
      { id: "d1", label: "Off", provider: "openai", auth_mode: "api_key", base_url: null, model: "gpt-6-luna", enabled: false, priority: 2 },
    ]),
    null,
  );

  const openaiMatch = embeddingHelpers.findReusableEmbeddingSource([
    { id: "a1", label: "Claude", provider: "anthropic", auth_mode: "api_key", base_url: null, model: "claude-sonnet-5-5", enabled: true, priority: 0 },
    { id: "o2", label: "OpenAI", provider: "openai", auth_mode: "api_key", base_url: null, model: "gpt-6-luna", enabled: true, priority: 1 },
    { id: "ol", label: "Ollama", provider: "ollama", auth_mode: "api_key", base_url: null, model: "qwen3.5", enabled: true, priority: 2 },
  ]);
  assert.equal(openaiMatch?.profileId, "o2");
  assert.equal(openaiMatch?.endpoint, "https://api.openai.com/v1/embeddings");
  assert.equal(openaiMatch?.autoKeyReuse, true);
  assert.equal(openaiMatch?.keyless, false);

  const ollamaMatch = embeddingHelpers.findReusableEmbeddingSource([
    { id: "ol", label: "Ollama", provider: "ollama", auth_mode: "api_key", base_url: "http://localhost:11434", model: "qwen3.5", enabled: true, priority: 0 },
  ]);
  assert.equal(ollamaMatch?.profileId, "ol");
  assert.equal(ollamaMatch?.endpoint, "http://localhost:11434/v1/embeddings");
  assert.equal(ollamaMatch?.suggestedModel, "nomic-embed-text");
  assert.equal(ollamaMatch?.keyless, true);
  assert.equal(ollamaMatch?.autoKeyReuse, false);

  const customMatch = embeddingHelpers.findReusableEmbeddingSource([
    { id: "r1", label: "Relay", provider: "custom", auth_mode: "api_key", base_url: "https://relay.example/v1", model: "gpt-6-luna", enabled: true, priority: 0 },
  ]);
  assert.equal(customMatch?.endpoint, "https://relay.example/v1/embeddings");
  assert.equal(customMatch?.autoKeyReuse, true);
});

test("D4b: resolveEmbeddingBannerMode collapses manual form when reusing or reusable, expands when manual", () => {
  const sampleReusable = { profileId: "o1" };
  assert.equal(
    embeddingHelpers.resolveEmbeddingBannerMode({ configuredExplicitly: false, available: true, reusable: sampleReusable }),
    "reusing",
  );
  assert.equal(
    embeddingHelpers.resolveEmbeddingBannerMode({ configuredExplicitly: false, available: false, reusable: sampleReusable }),
    "offer_reuse",
  );
  assert.equal(
    embeddingHelpers.resolveEmbeddingBannerMode({ configuredExplicitly: true, available: true, reusable: sampleReusable }),
    "explicit_ready",
  );
  assert.equal(
    embeddingHelpers.resolveEmbeddingBannerMode({ configuredExplicitly: false, available: false, reusable: null }),
    "manual",
  );
  assert.equal(
    embeddingHelpers.resolveEmbeddingBannerMode({ configuredExplicitly: true, available: false, reusable: sampleReusable }),
    "manual",
  );

  const embeddingSource = readFileSync("src/components/settings/EmbeddingSettings.tsx", "utf8");
  assert.match(embeddingSource, /data-embedding-custom-disclosure/);
  assert.match(embeddingSource, /<DisclosureSummary/);
  assert.match(embeddingSource, /ai_list_profiles/);
});
