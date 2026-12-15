#!/usr/bin/env node
/**
 * Local 90-question recall regression gate runner for Lantern's real product
 * grounding pipeline (`src-tauri/src/ai/grounding/recall_gate.rs`).
 *
 * Modes:
 *   --mode local  Zero cloud LLM calls, no context_line injection. Uses a local
 *                 Qwen3-Embedding-0.6B llama-server (:8093, auto-spawned if
 *                 missing and always stopped in `finally`).
 *   --mode full   Zero cloud LLM calls; injects a pre-generated local
 *                 `context-cache.json` (`--context-cache <path>`) into
 *                 `book_chunks` + real `ensure_fts_current` before embedding.
 *   --rewrite-cache <path>
 *                 Optional pre-generated book-blind `T+K+H` rewrite cache JSON;
 *                 routes each question through the real product
 *                 `query_rewrite::sanitize_rewrite` + `query_embeddings_batch`
 *                 + `rank_hybrid_multi` (`Multi-Query RRF`) path.
 *
 * Never calls any cloud API and never reads API keys.
 *
 * Usage:
 *   node scripts/recall-eval/run-recall-gate.mjs --mode local
 *   node scripts/recall-eval/run-recall-gate.mjs --mode full --context-cache /path/to/context-cache.json
 *   node scripts/recall-eval/run-recall-gate.mjs --mode full --context-cache /path/to/context-cache.json --rewrite-cache /path/to/rewrite-cache.json
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  PAIRED_89_EXCLUDE_IDS,
  compareCandidateDocs,
  diffAgainstRecordedRanks,
  fmtPct,
  renderCompareMarkdown,
  renderSummaryMarkdown,
  summarizeCandidates,
} from "./compare-candidates.mjs";
import { DEFAULT_BOOKS_DIR, ensureBooks } from "./fetch-books.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const DEFAULT_QUESTIONS = path.join(HERE, "questions.json");
const DEFAULT_BASELINES = path.join(HERE, "baselines.json");
const DEFAULT_EMBED_PORT = 8093;
const DEFAULT_EMBED_HOST = "127.0.0.1";
const DEFAULT_EMBED_MODEL = "qwen3-embedding-0.6b";
const DEFAULT_POOL = 50;

function usage() {
  console.log(
    [
      "Usage: node scripts/recall-eval/run-recall-gate.mjs [options]",
      "",
      "Modes:",
      "  --mode local|full            Gate mode (default: local)",
      "  --context-cache <path>       Cached context_line JSON (required for --mode full unless --candidates is set)",
      "  --rewrite-cache <path>       Optional cached book-blind T+K+H query rewrite JSON (enables Multi-Query RRF)",
      "  --adaptive-rewrite           Only apply cached rewrite when Round-1 retrieval is weak (mirrors no-fast-cloud mode)",
      "",
      "Books & Embedding:",
      `  --books-dir <dir>            EPUB cache dir (default: ${DEFAULT_BOOKS_DIR})`,
      "  --local-books <dir>          Copy verified EPUBs from a local directory before fetching",
      "  --offline                    Fail instead of downloading missing books",
      "  --allow-unverified           Accept valid EPUBs if Gutenberg archive bytes changed",
      `  --embed-url <url>            Local embedding endpoint (default: http://${DEFAULT_EMBED_HOST}:${DEFAULT_EMBED_PORT}/v1/embeddings)`,
      `  --embed-model <name>         Model identifier sent to product pipeline (default: ${DEFAULT_EMBED_MODEL})`,
      "  --embed-gguf <path>          Explicit GGUF path for auto-spawning llama-server",
      "  --no-spawn-embed             Require an already-running local embedding server",
      "  --fts-only                   Skip embeddings and run lexical FTS only",
      `  --pool <n>                   Per-channel retrieval candidate pool (default: ${DEFAULT_POOL})`,
      "",
      "Evaluation & Gate:",
      `  --baseline <path>            Baselines/gate JSON (default: ${path.relative(REPO_ROOT, DEFAULT_BASELINES)})`,
      "  --profile <name>             Baseline mode key to gate against (default: matches --mode)",
      "  --use-target-gate            Gate against post_wp5_targets.<mode> instead of modes.<mode>.gate",
      "  --compare <candidates.json>  Also run paired bootstrap comparison against a previous candidates.json",
      "  --candidates <path>          Evaluate an existing candidates.json without running Rust/llama-server",
      "  --out-dir <dir>              Output directory (default: /tmp/lantern-recall-gate/<mode>-<ts>)",
      "  --no-mac-ci-turn             Run cargo directly instead of wrapping with mac-ci-turn",
      "  --self-test                  Verify questions.json, baselines.json, and metric logic offline",
    ].join("\n"),
  );
  process.exit(0);
}

function parseArgs(argv) {
  const opts = {
    mode: "local",
    contextCache: process.env.RECALL_GATE_CONTEXT_CACHE || "",
    rewriteCache: process.env.RECALL_GATE_REWRITE_CACHE || "",
    adaptiveRewrite: process.env.RECALL_GATE_ADAPTIVE_REWRITE === "1" || process.env.RECALL_GATE_ADAPTIVE_REWRITE === "true",
    booksDir: DEFAULT_BOOKS_DIR,
    localBooks: process.env.RECALL_EVAL_LOCAL_BOOKS || "",
    offline: false,
    allowUnverified: false,
    embedUrl: process.env.RECALL_GATE_EMBED_URL || `http://${DEFAULT_EMBED_HOST}:${DEFAULT_EMBED_PORT}/v1/embeddings`,
    embedModel: process.env.RECALL_GATE_EMBED_MODEL || DEFAULT_EMBED_MODEL,
    embedGguf: process.env.RECALL_EVAL_EMBED_GGUF || "",
    spawnEmbed: true,
    ftsOnly: false,
    pool: Number(process.env.RECALL_GATE_POOL || DEFAULT_POOL),
    baselinePath: DEFAULT_BASELINES,
    profile: "",
    useTargetGate: false,
    comparePath: "",
    candidatesPath: "",
    outDir: "",
    useMacCiTurn: true,
    selfTest: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--mode" && i + 1 < argv.length) {
      opts.mode = argv[++i];
    } else if (arg === "--context-cache" && i + 1 < argv.length) {
      opts.contextCache = argv[++i];
    } else if (arg === "--rewrite-cache" && i + 1 < argv.length) {
      opts.rewriteCache = argv[++i];
    } else if (arg === "--adaptive-rewrite") {
      opts.adaptiveRewrite = true;
    } else if (arg === "--books-dir" && i + 1 < argv.length) {
      opts.booksDir = argv[++i];
    } else if (arg === "--local-books" && i + 1 < argv.length) {
      opts.localBooks = argv[++i];
    } else if (arg === "--offline") {
      opts.offline = true;
    } else if (arg === "--allow-unverified") {
      opts.allowUnverified = true;
    } else if (arg === "--embed-url" && i + 1 < argv.length) {
      opts.embedUrl = argv[++i];
    } else if (arg === "--embed-model" && i + 1 < argv.length) {
      opts.embedModel = argv[++i];
    } else if (arg === "--embed-gguf" && i + 1 < argv.length) {
      opts.embedGguf = argv[++i];
    } else if (arg === "--no-spawn-embed") {
      opts.spawnEmbed = false;
    } else if (arg === "--fts-only") {
      opts.ftsOnly = true;
    } else if (arg === "--pool" && i + 1 < argv.length) {
      opts.pool = Number(argv[++i]);
    } else if (arg === "--baseline" && i + 1 < argv.length) {
      opts.baselinePath = argv[++i];
    } else if (arg === "--profile" && i + 1 < argv.length) {
      opts.profile = argv[++i];
    } else if (arg === "--use-target-gate") {
      opts.useTargetGate = true;
    } else if (arg === "--compare" && i + 1 < argv.length) {
      opts.comparePath = argv[++i];
    } else if (arg === "--candidates" && i + 1 < argv.length) {
      opts.candidatesPath = argv[++i];
    } else if (arg === "--out-dir" && i + 1 < argv.length) {
      opts.outDir = argv[++i];
    } else if (arg === "--no-mac-ci-turn") {
      opts.useMacCiTurn = false;
    } else if (arg === "--self-test") {
      opts.selfTest = true;
    } else if (arg === "-h" || arg === "--help") {
      usage();
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (opts.mode !== "local" && opts.mode !== "full") {
    throw new Error(`Invalid --mode "${opts.mode}" (expected "local" or "full")`);
  }
  if (!Number.isInteger(opts.pool) || opts.pool < 1) {
    throw new Error(`Invalid --pool "${opts.pool}" (expected positive integer)`);
  }
  return opts;
}

function commandExists(cmd) {
  const res = spawnSync("which", [cmd], { stdio: "ignore" });
  return !res.error && res.status === 0;
}

function findQwen3EmbedGguf(explicitPath) {
  if (explicitPath) {
    if (!fs.existsSync(explicitPath)) {
      throw new Error(`--embed-gguf file not found: ${explicitPath}`);
    }
    return explicitPath;
  }
  const hfRoot = path.join(
    os.homedir(),
    ".cache",
    "huggingface",
    "hub",
    "models--Qwen--Qwen3-Embedding-0.6B-GGUF",
    "snapshots",
  );
  if (!fs.existsSync(hfRoot)) return null;
  for (const snap of fs.readdirSync(hfRoot)) {
    const snapDir = path.join(hfRoot, snap);
    if (!fs.statSync(snapDir).isDirectory()) continue;
    const preferred = path.join(snapDir, "Qwen3-Embedding-0.6B-Q8_0.gguf");
    if (fs.existsSync(preferred)) return preferred;
    const anyGguf = fs.readdirSync(snapDir).find((f) => f.endsWith(".gguf"));
    if (anyGguf) return path.join(snapDir, anyGguf);
  }
  return null;
}

async function probeEmbeddingServer(embedUrl, embedModel) {
  try {
    const res = await fetch(embedUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: embedModel, input: ["probe"] }),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const vec = data?.data?.[0]?.embedding;
    if (Array.isArray(vec) && vec.length > 0 && Number.isFinite(vec[0])) {
      return vec.length;
    }
    return null;
  } catch {
    return null;
  }
}

function isLocalhostUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.hostname === "127.0.0.1" || u.hostname === "localhost";
  } catch {
    return false;
  }
}

async function ensureEmbeddingServer(opts, outDir) {
  const existingDim = await probeEmbeddingServer(opts.embedUrl, opts.embedModel);
  if (existingDim) {
    console.log(`[recall-gate] reusing embedding server at ${opts.embedUrl} (dim=${existingDim})`);
    return { dim: existingDim, stop: async () => {} };
  }

  if (!opts.spawnEmbed) {
    throw new Error(
      `Embedding server at ${opts.embedUrl} is not reachable and --no-spawn-embed was set.`,
    );
  }
  if (!isLocalhostUrl(opts.embedUrl)) {
    throw new Error(
      `Refusing to auto-spawn llama-server for non-local URL ${opts.embedUrl}. Pass a local endpoint or --no-spawn-embed.`,
    );
  }
  if (!commandExists("llama-server")) {
    throw new Error(
      `llama-server is not installed or not in PATH. Start a local OpenAI-compatible embedding server on ${opts.embedUrl} or pass --fts-only.`,
    );
  }

  const gguf = findQwen3EmbedGguf(opts.embedGguf);
  if (!gguf) {
    throw new Error(
      `Qwen3-Embedding-0.6B GGUF not found in ~/.cache/huggingface/hub/models--Qwen--Qwen3-Embedding-0.6B-GGUF. Pass --embed-gguf <path> or start llama-server manually.`,
    );
  }

  const parsed = new URL(opts.embedUrl);
  const host = parsed.hostname;
  const port = parsed.port || String(DEFAULT_EMBED_PORT);
  const logPath = path.join(outDir, "llama-embed.log");
  const logFd = fs.openSync(logPath, "w");

  console.log(`[recall-gate] starting headless llama-server on ${host}:${port} (${path.basename(gguf)})`);
  const child = spawn(
    "llama-server",
    [
      "-m",
      gguf,
      "--embedding",
      "--pooling",
      "last",
      "--host",
      host,
      "--port",
      port,
      "-c",
      "8192",
      "-ub",
      "8192",
      "-b",
      "8192",
    ],
    {
      stdio: ["ignore", logFd, logFd],
      detached: false,
    },
  );
  fs.closeSync(logFd);

  let exited = false;
  let exitCode = null;
  child.once("exit", (code) => {
    exited = true;
    exitCode = code;
  });

  const stop = async () => {
    if (exited || child.killed) return;
    console.log(`[recall-gate] stopping temporary llama-server (pid=${child.pid})`);
    child.kill("SIGTERM");
    const deadline = Date.now() + 5000;
    while (!exited && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!exited) {
      child.kill("SIGKILL");
    }
  };

  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(`llama-server exited prematurely (code=${exitCode}). See ${logPath}`);
    }
    const dim = await probeEmbeddingServer(opts.embedUrl, opts.embedModel);
    if (dim) {
      console.log(`[recall-gate] llama-server ready (pid=${child.pid}, dim=${dim})`);
      return { dim, stop };
    }
    await new Promise((r) => setTimeout(r, 400));
  }

  await stop();
  throw new Error(`Timed out waiting for llama-server at ${opts.embedUrl}. See ${logPath}`);
}

function runRustGate({
  questionsPath,
  booksDir,
  outPath,
  pool,
  embedUrl,
  embedModel,
  embedDim,
  contextCache,
  rewriteCache,
  adaptiveRewrite,
  useMacCiTurn,
}) {
  const cargoArgs = [
    "test",
    "--manifest-path",
    path.join(REPO_ROOT, "src-tauri", "Cargo.toml"),
    "--lib",
    "grounding::recall_gate::run_recall_gate",
    "--",
    "--ignored",
    "--nocapture",
  ];

  const env = {
    ...process.env,
    RECALL_GATE_QUESTIONS: questionsPath,
    RECALL_GATE_BOOKS: booksDir,
    RECALL_GATE_OUT: outPath,
    RECALL_GATE_POOL: String(pool),
  };
  if (embedUrl && embedModel) {
    env.RECALL_GATE_EMBED_URL = embedUrl;
    env.RECALL_GATE_EMBED_MODEL = embedModel;
    if (embedDim) env.RECALL_GATE_EMBED_DIM = String(embedDim);
  } else {
    delete env.RECALL_GATE_EMBED_URL;
    delete env.RECALL_GATE_EMBED_MODEL;
    delete env.RECALL_GATE_EMBED_DIM;
  }
  if (contextCache) {
    env.RECALL_GATE_CONTEXT_CACHE = contextCache;
  } else {
    delete env.RECALL_GATE_CONTEXT_CACHE;
  }
  if (rewriteCache) {
    env.RECALL_GATE_REWRITE_CACHE = rewriteCache;
  } else {
    delete env.RECALL_GATE_REWRITE_CACHE;
  }
  if (adaptiveRewrite) {
    env.RECALL_GATE_ADAPTIVE_REWRITE = "1";
  } else {
    delete env.RECALL_GATE_ADAPTIVE_REWRITE;
  }

  const wrap = useMacCiTurn && process.platform === "darwin" && commandExists("mac-ci-turn");
  const cmd = wrap ? "mac-ci-turn" : "cargo";
  const args = wrap ? ["cargo", ...cargoArgs] : cargoArgs;
  console.log(`[recall-gate] running: ${cmd} ${args.join(" ")}`);

  const res = spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    env,
    stdio: "inherit",
  });
  if (res.error) {
    throw new Error(`Failed to launch ${cmd}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`${cmd} exited with status ${res.status}`);
  }
}

function checkGate(summary, gateSpec) {
  if (!gateSpec || typeof gateSpec !== "object") {
    return { passed: true, checks: [] };
  }
  const checks = [];
  const pushCheck = (name, measured, op, threshold, passed, format = (v) => String(v)) => {
    checks.push({
      name,
      measured,
      op,
      threshold,
      passed,
      measured_display: format(measured),
      threshold_display: format(threshold),
    });
  };

  if (typeof gateSpec.min_gold_found === "number") {
    const v = summary.meta.gold_found;
    pushCheck("gold_found", v, ">=", gateSpec.min_gold_found, v >= gateSpec.min_gold_found);
  }
  if (typeof gateSpec.min_recall_12 === "number") {
    const v = summary.all.recall_12;
    pushCheck("recall_12", v, ">=", gateSpec.min_recall_12, v >= gateSpec.min_recall_12, fmtPct);
  }
  if (typeof gateSpec.min_recall_20 === "number") {
    const v = summary.all.recall_20;
    pushCheck("recall_20", v, ">=", gateSpec.min_recall_20, v >= gateSpec.min_recall_20, fmtPct);
  }
  if (typeof gateSpec.min_recall_50 === "number") {
    const v = summary.all.recall_50;
    pushCheck("recall_50", v, ">=", gateSpec.min_recall_50, v >= gateSpec.min_recall_50, fmtPct);
  }
  if (typeof gateSpec.max_not_in_top50 === "number") {
    const v = summary.all.not_in_top50;
    pushCheck("not_in_top50", v, "<=", gateSpec.max_not_in_top50, v <= gateSpec.max_not_in_top50);
  }
  if (typeof gateSpec.min_mrr_12 === "number") {
    const v = summary.all.mrr_12;
    pushCheck("mrr_12", v, ">=", gateSpec.min_mrr_12, v >= gateSpec.min_mrr_12, (n) => n.toFixed(4));
  }

  return {
    passed: checks.every((c) => c.passed),
    checks,
  };
}

function renderGateReport({
  opts,
  candidatesDoc,
  profileKey,
  gateLabel,
  fullSummary,
  paired89Summary,
  rankDiff,
  gateResult,
  compareReport,
}) {
  const fmtList = (list) =>
    list.map((r) => `\`${r.id}\`(#${r.base_rank ?? ">50"}→#${r.exp_rank ?? ">50"})`).join(", ") || "无";
  const rewriteModeTag = candidatesDoc?.adaptive_rewrite ? "adaptive-rewrite" : "rewrite";
  const rewriteLabel = candidatesDoc?.rewrite_cache_model
    ? ` + ${rewriteModeTag}:${candidatesDoc.rewrite_cache_model} (${candidatesDoc.rewrites_applied ?? 0}/90)`
    : "";
  const lines = [
    renderSummaryMarkdown(fullSummary, `Recall Gate (${opts.mode}${rewriteLabel})`),
    "## 89 题配对口径对照（排除 `pp-27`，与 `SUMMARY-E0-E6.md` 对齐）",
    "",
    "| 口径 | 题数 | Recall@6 | Recall@12 | Recall@20 | Recall@50 | MRR@12 | nDCG@12 | Gold∉50 |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    `| Paired-89 | ${paired89Summary.all.count} | ${fmtPct(paired89Summary.all.recall_6)} | ${fmtPct(paired89Summary.all.recall_12)} | ${fmtPct(paired89Summary.all.recall_20)} | ${fmtPct(paired89Summary.all.recall_50)} | ${paired89Summary.all.mrr_12.toFixed(4)} | ${paired89Summary.all.ndcg_12.toFixed(4)} | ${paired89Summary.all.not_in_top50} |`,
    "",
  ];

  if (rankDiff.compared > 0) {
    lines.push(
      `## 逐题变化（对照基线 \`${profileKey}\`，共配对 ${rankDiff.compared} 题）`,
      "",
      `- **Recall@12**：救回 **${rankDiff.rescued_r12.length}**（${fmtList(rankDiff.rescued_r12)}）；回退 **${rankDiff.regressed_r12.length}**（${fmtList(rankDiff.regressed_r12)}）`,
      `- **Recall@20**：救回 **${rankDiff.rescued_r20.length}**（${fmtList(rankDiff.rescued_r20)}）；回退 **${rankDiff.regressed_r20.length}**（${fmtList(rankDiff.regressed_r20)}）`,
      "",
    );
  }

  lines.push(
    `## 门禁校验（${gateLabel}：${gateResult.passed ? "PASS" : "FAIL"}）`,
    "",
    "| 指标 | 实测 | 门禁要求 | 结果 |",
    "| --- | ---: | ---: | :---: |",
  );
  for (const c of gateResult.checks) {
    lines.push(`| ${c.name} | ${c.measured_display} | ${c.op} ${c.threshold_display} | ${c.passed ? "PASS" : "FAIL"} |`);
  }
  if (gateResult.checks.length === 0) {
    lines.push("| （无配置阈值） | — | — | SKIP |");
  }
  lines.push("");

  if (compareReport) {
    lines.push("---", "", renderCompareMarkdown(compareReport));
  }
  return lines.join("\n");
}

function runSelfTest(opts) {
  const questions = JSON.parse(fs.readFileSync(DEFAULT_QUESTIONS, "utf8"));
  if (!Array.isArray(questions) || questions.length !== 90) {
    throw new Error(`Expected 90 questions in questions.json, got ${questions?.length}`);
  }
  const seenIds = new Set();
  for (const q of questions) {
    for (const field of ["id", "book", "question", "lang", "gold", "type"]) {
      if (typeof q[field] !== "string" || !q[field].trim()) {
        throw new Error(`Question ${q.id || "?"} missing non-empty field "${field}"`);
      }
    }
    if (seenIds.has(q.id)) throw new Error(`Duplicate question id: ${q.id}`);
    seenIds.add(q.id);
  }
  const baselines = JSON.parse(fs.readFileSync(opts.baselinePath, "utf8"));
  if (!baselines.modes?.local?.gate || !baselines.post_wp5_targets?.local || !baselines.post_wp5_targets?.full) {
    throw new Error("baselines.json missing required modes.local.gate or post_wp5_targets");
  }
  // Verify metric math on a tiny synthetic fixture.
  const synthetic = {
    eval_mode: "local",
    mode: "hybrid",
    embed_model: "test",
    pool: 50,
    questions: [
      {
        id: "q1",
        book: "pg1342",
        lang: "zh",
        type: "no-name",
        gold_found: true,
        gold_chunk_ids: ["c1"],
        candidates: [
          { chunk_id: "c0", fused_rank: 1, fts_rank: 1, vector_rank: 2 },
          { chunk_id: "c1", fused_rank: 2, fts_rank: null, vector_rank: 1 },
        ],
      },
      {
        id: "q2",
        book: "pg1661",
        lang: "en",
        type: "detail",
        gold_found: true,
        gold_chunk_ids: ["c9"],
        candidates: [{ chunk_id: "c2", fused_rank: 1, fts_rank: 1, vector_rank: 1 }],
      },
    ],
  };
  const s = summarizeCandidates(synthetic);
  if (s.all.recall_12 !== 0.5 || s.all.mrr_12 !== 0.25 || s.all.not_in_top50 !== 1) {
    throw new Error(`Synthetic metric self-test failed: ${JSON.stringify(s.all)}`);
  }
  console.log(`[recall-gate] self-test passed (questions=${questions.length}, baselines=${opts.baselinePath})`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.selfTest) {
    runSelfTest(opts);
    return;
  }

  if (opts.mode === "full" && !opts.candidatesPath && !opts.contextCache) {
    throw new Error(
      `--mode full requires --context-cache <path> (or RECALL_GATE_CONTEXT_CACHE). ` +
        `This script never calls cloud LLMs; pass a pre-generated local context-cache.json.`,
    );
  }
  if (opts.contextCache && !fs.existsSync(opts.contextCache)) {
    throw new Error(`Context cache file not found: ${opts.contextCache}`);
  }
  if (opts.rewriteCache && !fs.existsSync(opts.rewriteCache)) {
    throw new Error(`Rewrite cache file not found: ${opts.rewriteCache}`);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = path.resolve(opts.outDir || path.join(os.tmpdir(), "lantern-recall-gate", `${opts.mode}-${stamp}`));
  fs.mkdirSync(outDir, { recursive: true });

  let candidatesPath = opts.candidatesPath ? path.resolve(opts.candidatesPath) : path.join(outDir, "candidates.json");

  if (!opts.candidatesPath) {
    const { booksDir } = await ensureBooks({
      booksDir: opts.booksDir,
      localDir: opts.localBooks,
      allowUnverified: opts.allowUnverified,
      skipNetwork: opts.offline,
    });

    let server = { dim: null, stop: async () => {} };
    if (!opts.ftsOnly) {
      server = await ensureEmbeddingServer(opts, outDir);
    }

    try {
      runRustGate({
        questionsPath: DEFAULT_QUESTIONS,
        booksDir,
        outPath: candidatesPath,
        pool: opts.pool,
        embedUrl: opts.ftsOnly ? "" : opts.embedUrl,
        embedModel: opts.ftsOnly ? "" : opts.embedModel,
        embedDim: server.dim,
        contextCache: opts.mode === "full" ? path.resolve(opts.contextCache) : "",
        rewriteCache: opts.rewriteCache ? path.resolve(opts.rewriteCache) : "",
        adaptiveRewrite: opts.adaptiveRewrite,
        useMacCiTurn: opts.useMacCiTurn,
      });
    } finally {
      await server.stop();
    }
  }

  const candidatesDoc = JSON.parse(fs.readFileSync(candidatesPath, "utf8"));
  const baselines = JSON.parse(fs.readFileSync(opts.baselinePath, "utf8"));
  const hasRewrite = Boolean(opts.rewriteCache || candidatesDoc.rewrite_cache_model);
  const isAdaptive = Boolean(opts.adaptiveRewrite || candidatesDoc.adaptive_rewrite);
  const autoProfile =
    hasRewrite && !isAdaptive && baselines.modes?.[`${opts.mode}_rewrite`]
      ? `${opts.mode}_rewrite`
      : opts.mode;
  const profileKey = opts.profile || autoProfile;
  const profile = baselines.modes?.[profileKey] || null;
  const gateSpec = opts.useTargetGate
    ? baselines.post_wp5_targets?.[profileKey]
    : profile?.gate;
  const gateLabel = opts.useTargetGate
    ? `post_wp5_targets.${profileKey}`
    : `modes.${profileKey}.gate`;

  const fullSummary = summarizeCandidates(candidatesDoc);
  const paired89Summary = summarizeCandidates(candidatesDoc, { excludeIds: PAIRED_89_EXCLUDE_IDS });
  const rankDiff = diffAgainstRecordedRanks(profile?.recorded?.per_question_ranks, fullSummary);
  const gateResult = checkGate(fullSummary, gateSpec);

  let compareReport = null;
  if (opts.comparePath) {
    const baseDoc = JSON.parse(fs.readFileSync(opts.comparePath, "utf8"));
    compareReport = compareCandidateDocs(baseDoc, candidatesDoc, {
      label: `Recall Gate (${opts.mode})`,
      baseFile: opts.comparePath,
      expFile: candidatesPath,
      includeNewlyFound: true,
    });
    fs.writeFileSync(
      path.join(outDir, "compare.json"),
      `${JSON.stringify(compareReport, null, 2)}\n`,
      "utf8",
    );
  }

  const summaryOut = {
    mode: opts.mode,
    profile: profileKey,
    gate_label: gateLabel,
    rewrite_cache_model: candidatesDoc.rewrite_cache_model || null,
    adaptive_rewrite: Boolean(candidatesDoc.adaptive_rewrite),
    rewrites_applied: candidatesDoc.rewrites_applied ?? 0,
    candidates_path: candidatesPath,
    timings_ms: candidatesDoc.timings_ms || null,
    full: fullSummary,
    paired_89: paired89Summary,
    rank_diff: rankDiff,
    gate: gateResult,
  };
  const reportMd = renderGateReport({
    opts,
    candidatesDoc,
    profileKey,
    gateLabel,
    fullSummary,
    paired89Summary,
    rankDiff,
    gateResult,
    compareReport,
  });

  fs.writeFileSync(path.join(outDir, "summary.json"), `${JSON.stringify(summaryOut, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(outDir, "report.md"), reportMd, "utf8");

  console.log("");
  console.log(reportMd);
  console.log(`[recall-gate] artifacts written to ${outDir}`);

  if (!gateResult.passed) {
    const failed = gateResult.checks
      .filter((c) => !c.passed)
      .map((c) => `${c.name}=${c.measured_display} (need ${c.op} ${c.threshold_display})`)
      .join(", ");
    console.error(`[recall-gate] GATE FAILED: ${failed}`);
    process.exit(1);
  }
  console.log("[recall-gate] GATE PASSED");
}

main().catch((err) => {
  console.error(`[recall-gate] error: ${err.message}`);
  process.exit(1);
});
