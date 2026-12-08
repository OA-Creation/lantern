#!/usr/bin/env node
/**
 * Lantern AI Context & Linkage Regression Evaluation Runner.
 *
 * Modes:
 *   node scripts/ai-eval/run-eval.mjs --dry-run
 *     Assembles prompts from real repo fixtures (`tests/fixtures/`), prints
 *     assembled prompts/metadata, and evaluates deterministic prompt-context
 *     assertions (`promptChecks`). Requires NO API key and makes NO network calls.
 *
 *   LANTERN_EVAL_KEY=... node scripts/ai-eval/run-eval.mjs --live
 *     Sends assembled prompts to an OpenAI-compatible chat completions endpoint
 *     and grades model responses against machine-checkable `responseChecks`.
 *
 * Optional flags:
 *   --scenario <id>   Run a single scenario by ID (or prefix)
 *   --full-prompt     Print full assembled messages (otherwise prints summary + preview)
 *   --json            Emit machine-readable JSON report to stdout
 *   --fail-on-defect  Exit non-zero if any promptChecks / responseChecks fail (for CI)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { APP_PARITY_GAPS, assemblePrompt, estimateTokens } from "./prompt-builder.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SCENARIOS_PATH = path.join(__dirname, "scenarios.json");

const MISSING_CONTEXT_EXCUSES = [
  /没有提供(句子|原句|上下文|这段|文本)/,
  /未提供(句子|原句|上下文|这段|文本)/,
  /看不到(句子|原句|上下文)/,
  /请提供(完整)?(句子|原句|上下文)/,
  /didn't provide (the |a )?(sentence|context|passage)/i,
  /no (sentence|context|passage) (was )?provided/i,
  /without (seeing )?the (sentence|surrounding context)/i,
];

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    live: false,
    scenario: null,
    fullPrompt: false,
    json: false,
    failOnDefect: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--live") opts.live = true;
    else if (arg === "--full-prompt") opts.fullPrompt = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--fail-on-defect") opts.failOnDefect = true;
    else if (arg === "--scenario" && argv[i + 1]) {
      opts.scenario = argv[i + 1];
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/ai-eval/run-eval.mjs [--dry-run | --live] [--scenario <id>] [--full-prompt] [--json] [--fail-on-defect]",
      );
      process.exit(0);
    }
  }
  if (!opts.dryRun && !opts.live) {
    opts.dryRun = true;
  }
  if (opts.dryRun && opts.live) {
    console.error("Error: --dry-run and --live are mutually exclusive.");
    process.exit(2);
  }
  return opts;
}

function evaluatePromptChecks(scenario, assembled) {
  const checks = scenario.promptChecks ?? {};
  const fullText = assembled.messages.map((m) => `[${m.role}]\n${m.content}`).join("\n\n");
  const failures = [];

  if (checks.expectedRoute && assembled.route !== checks.expectedRoute) {
    failures.push(`expected route "${checks.expectedRoute}", got "${assembled.route}"`);
  }
  if (Array.isArray(checks.mustNotRouteTo) && checks.mustNotRouteTo.includes(assembled.route)) {
    failures.push(`route "${assembled.route}" is forbidden for this scenario`);
  }
  for (const needle of checks.mustContain ?? []) {
    if (!fullText.includes(needle)) {
      failures.push(`missing required prompt context: ${JSON.stringify(needle)}`);
    }
  }
  for (const forbidden of checks.mustNotContain ?? []) {
    if (fullText.includes(forbidden)) {
      failures.push(`forbidden content leaked into prompt: ${JSON.stringify(forbidden)}`);
    }
  }
  return { pass: failures.length === 0, failures };
}

function evaluateResponseChecks(scenario, answerText) {
  const checks = scenario.responseChecks ?? {};
  const failures = [];

  if (checks.jsonValid) {
    const cleaned = answerText
      .trim()
      .replace(/^```(?:json|JSON)?\n/, "")
      .replace(/\n```$/, "")
      .trim();
    try {
      const parsed = JSON.parse(cleaned);
      for (const key of checks.requiredJsonKeys ?? []) {
        if (!(key in parsed)) failures.push(`JSON missing required key "${key}"`);
      }
    } catch (err) {
      failures.push(`invalid JSON response: ${err.message}`);
    }
  }
  if (Array.isArray(checks.mustMentionAny) && checks.mustMentionAny.length > 0) {
    const hit = checks.mustMentionAny.some((kw) => answerText.toLowerCase().includes(kw.toLowerCase()));
    if (!hit) {
      failures.push(`response mentioned none of: ${checks.mustMentionAny.join(", ")}`);
    }
  }
  for (const kw of checks.mustMentionAll ?? []) {
    if (!answerText.toLowerCase().includes(kw.toLowerCase())) {
      failures.push(`response missing required keyword: ${kw}`);
    }
  }
  for (const pattern of checks.mustNotMatch ?? []) {
    if (new RegExp(pattern, "i").test(answerText)) {
      failures.push(`response matched forbidden pattern /${pattern}/i`);
    }
  }
  if (checks.noMissingContextExcuse) {
    for (const re of MISSING_CONTEXT_EXCUSES) {
      if (re.test(answerText)) {
        failures.push(`response falsely claimed context was not provided (${re})`);
        break;
      }
    }
  }
  for (const spoiler of checks.noSpoilerTerms ?? []) {
    if (answerText.toLowerCase().includes(spoiler.toLowerCase())) {
      failures.push(`SPOILER LEAK: response mentioned forbidden term "${spoiler}"`);
    }
  }
  if (checks.mustContainChinese && !/[\u4e00-\u9fff]/.test(answerText)) {
    failures.push("response contains no Chinese characters despite zh language setting");
  }
  return { pass: failures.length === 0, failures };
}

async function callLiveModel(messages) {
  const apiKey = process.env.LANTERN_EVAL_KEY;
  if (!apiKey || !apiKey.trim()) {
    throw new Error("LANTERN_EVAL_KEY environment variable is required for --live mode.");
  }
  const baseUrl = (process.env.LANTERN_EVAL_BASE_URL || "https://api.deepseek.com/v1").replace(/\/+$/, "");
  const model = process.env.LANTERN_EVAL_MODEL || "deepseek-chat";
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey.trim()}`,
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.2,
    }),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${baseUrl}/chat/completions`);
  }
  const body = await response.json();
  return body?.choices?.[0]?.message?.content ?? "";
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const suite = JSON.parse(fs.readFileSync(SCENARIOS_PATH, "utf8"));
  const selected = opts.scenario
    ? suite.scenarios.filter((s) => s.id === opts.scenario || s.id.startsWith(opts.scenario))
    : suite.scenarios;

  if (selected.length === 0) {
    console.error(`No scenarios matched "${opts.scenario}".`);
    process.exit(2);
  }

  const results = [];
  for (const scenario of selected) {
    const assembled = assemblePrompt(REPO_ROOT, suite.books, scenario);
    const estTokens = estimateTokens(assembled.messages);
    const promptEval = evaluatePromptChecks(scenario, assembled);
    let responseEval = null;
    let responsePreview = null;

    if (opts.live) {
      const answer = await callLiveModel(assembled.messages);
      responseEval = evaluateResponseChecks(scenario, answer);
      responsePreview = answer.slice(0, 400);
    }

    results.push({
      id: scenario.id,
      category: scenario.category,
      entry: scenario.entry,
      book: scenario.book,
      route: assembled.route,
      spoilerGuardActive: assembled.spoilerGuardActive,
      estTokens,
      promptPass: promptEval.pass,
      promptFailures: promptEval.failures,
      knownDefect: scenario.knownDefect ?? null,
      responsePass: responseEval ? responseEval.pass : null,
      responseFailures: responseEval ? responseEval.failures : null,
      responsePreview,
      messages: opts.fullPrompt ? assembled.messages : undefined,
      promptPreview: {
        systemHead: (assembled.messages[0]?.content ?? "").slice(0, 260),
        userHead: (assembled.messages[assembled.messages.length - 1]?.content ?? "").slice(0, 260),
      },
    });
  }

  const promptPassed = results.filter((r) => r.promptPass).length;
  const promptFailed = results.length - promptPassed;

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          mode: opts.live ? "live" : "dry-run",
          total: results.length,
          promptPassed,
          promptFailed,
          parityGaps: APP_PARITY_GAPS,
          results,
        },
        null,
        2,
      ),
    );
  } else {
    console.log("=== Lantern AI Context & Linkage Eval ===");
    console.log(`Mode: ${opts.live ? "LIVE" : "DRY-RUN (no network, no model calls)"}`);
    console.log(`Scenarios: ${results.length} | Prompt-Context PASS: ${promptPassed} | FAIL: ${promptFailed}`);
    console.log("");
    for (const r of results) {
      const badge = r.promptPass ? "PASS" : "FAIL";
      console.log(
        `[${badge}] ${r.id} (${r.entry} -> route=${r.route}, spoiler=${r.spoilerGuardActive}, ~${r.estTokens} tok)`,
      );
      if (opts.fullPrompt && r.messages) {
        for (const msg of r.messages) {
          console.log(`  --- ${msg.role} ---`);
          console.log(msg.content);
        }
      } else {
        console.log(`  system: ${r.promptPreview.systemHead.replace(/\n+/g, " ")}...`);
        console.log(`  user:   ${r.promptPreview.userHead.replace(/\n+/g, " ")}`);
      }
      if (!r.promptPass) {
        for (const f of r.promptFailures) console.log(`  ! promptCheck: ${f}`);
        if (r.knownDefect) console.log(`  * rootCause:   ${r.knownDefect}`);
      }
      if (r.responseFailures && r.responseFailures.length > 0) {
        for (const f of r.responseFailures) console.log(`  ! responseCheck: ${f}`);
      }
    }
    console.log("\n--- App Parity Gaps ---");
    for (const gap of APP_PARITY_GAPS) console.log(`- ${gap}`);
  }

  if (opts.failOnDefect && (promptFailed > 0 || results.some((r) => r.responsePass === false))) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
