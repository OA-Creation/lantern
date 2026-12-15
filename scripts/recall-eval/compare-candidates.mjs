#!/usr/bin/env node
/**
 * Evaluate and compare retrieval candidate dumps produced by
 * `src-tauri/src/ai/grounding/recall_gate.rs`.
 *
 * Usage:
 *   # Paired comparison (Baseline vs Experiment):
 *   node scripts/recall-eval/compare-candidates.mjs <baseline-candidates.json> <exp-candidates.json> <out-dir> [--label <name>] [--include-newly-found]
 *
 *   # Single-run summary:
 *   node scripts/recall-eval/compare-candidates.mjs --summary <candidates.json> [--out-dir <dir>] [--label <name>]
 *
 * Metric definitions (strictly aligned with SUMMARY-E0-E6.md):
 *   - Candidate order: `fused_rank` ascending (ties broken by array index).
 *   - Binary relevance: candidate is relevant iff `chunk_id` is in `gold_chunk_ids`.
 *   - Recall@k (k in {6, 12, 20, 50}): 1 if at least one relevant chunk is in top k, else 0.
 *   - MRR@12: 1 / rank of first relevant chunk if rank <= 12, else 0.
 *   - nDCG@12: binary DCG@12 / IDCG@12 with ideal count = min(12, |gold_chunk_ids|).
 *   - Paired bootstrap: 1000 resamples with Mulberry32 seed `20261214`, 95% percentile CI.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const METRICS = ["recall_6", "recall_12", "recall_20", "recall_50", "mrr_12", "ndcg_12"];
export const BOOTSTRAP_ITERS = 1000;
export const BOOTSTRAP_SEED = 20261214;
export const TYPE_ORDER = ["character", "plot", "detail", "theme", "no-name"];
export const LANG_ORDER = ["zh", "en"];
export const BOOK_ORDER = ["pg1342", "pg1661", "pg84"];
export const PAIRED_89_EXCLUDE_IDS = ["pp-27"];

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantile(sorted, p) {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * p;
  const base = Math.floor(pos);
  const rest = pos - base;
  const next = sorted[base + 1] ?? sorted[base];
  return sorted[base] + rest * (next - sorted[base]);
}

function mean(values) {
  if (values.length === 0) return null;
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) sum += values[i];
  return sum / values.length;
}

export function round4(n) {
  return n === null || n === undefined ? null : Math.round(n * 10000) / 10000;
}

export function sortByFusedRank(candidates) {
  return (Array.isArray(candidates) ? candidates : [])
    .map((c, idx) => ({ c, idx }))
    .sort((a, b) => {
      const ra = typeof a.c.fused_rank === "number" ? a.c.fused_rank : Infinity;
      const rb = typeof b.c.fused_rank === "number" ? b.c.fused_rank : Infinity;
      if (ra !== rb) return ra - rb;
      return a.idx - b.idx;
    })
    .map((entry) => entry.c);
}

function firstRelevantRank(ranked, goldSet) {
  for (let i = 0; i < ranked.length; i += 1) {
    if (goldSet.has(ranked[i].chunk_id)) return i + 1;
  }
  return null;
}

function bestChannelRank(ranked, goldSet, field) {
  let best = null;
  for (let i = 0; i < ranked.length; i += 1) {
    if (!goldSet.has(ranked[i].chunk_id)) continue;
    const rank = ranked[i][field];
    if (typeof rank === "number" && (best === null || rank < best)) {
      best = rank;
    }
  }
  return best;
}

export function computeQuestionMetrics(ranked, goldSet) {
  const firstRank = firstRelevantRank(ranked, goldSet);
  const recall_6 = firstRank !== null && firstRank <= 6 ? 1 : 0;
  const recall_12 = firstRank !== null && firstRank <= 12 ? 1 : 0;
  const recall_20 = firstRank !== null && firstRank <= 20 ? 1 : 0;
  const recall_50 = firstRank !== null && firstRank <= 50 ? 1 : 0;
  const mrr_12 = firstRank !== null && firstRank <= 12 ? 1 / firstRank : 0;

  let dcg = 0;
  const limit = Math.min(12, ranked.length);
  for (let i = 0; i < limit; i += 1) {
    if (goldSet.has(ranked[i].chunk_id)) {
      dcg += 1 / Math.log2(i + 2);
    }
  }
  let idcg = 0;
  const idealCount = Math.min(12, goldSet.size);
  for (let i = 0; i < idealCount; i += 1) {
    idcg += 1 / Math.log2(i + 2);
  }
  const ndcg_12 = idcg > 0 ? dcg / idcg : 0;

  return {
    first_rank: firstRank,
    fts_first_rank: bestChannelRank(ranked, goldSet, "fts_rank"),
    vector_first_rank: bestChannelRank(ranked, goldSet, "vector_rank"),
    recall_6,
    recall_12,
    recall_20,
    recall_50,
    mrr_12,
    ndcg_12,
  };
}

function groupKeys(items, keyFn, preferred = []) {
  const seen = new Set(items.map(keyFn));
  const ordered = preferred.filter((k) => seen.has(k));
  const rest = [...seen].filter((k) => !preferred.includes(k)).sort();
  return [...ordered, ...rest];
}

function summarizeGroup(items) {
  const count = items.length;
  if (count === 0) {
    return {
      count: 0,
      not_in_top50: 0,
      recall_6: 0,
      recall_12: 0,
      recall_20: 0,
      recall_50: 0,
      mrr_12: 0,
      ndcg_12: 0,
    };
  }
  const summary = {
    count,
    not_in_top50: items.filter((it) => it.metrics.recall_50 === 0).length,
  };
  for (const metric of METRICS) {
    summary[metric] = round4(mean(items.map((it) => it.metrics[metric])));
  }
  return summary;
}

export function summarizeCandidates(doc, { excludeIds = [] } = {}) {
  const excludeSet = new Set(excludeIds);
  const questions = Array.isArray(doc.questions) ? doc.questions : [];
  const evaluated = [];
  const missingGoldIds = [];
  const excludedIds = [];
  const perQuestionRanks = {};

  for (const q of questions) {
    const goldIds = Array.isArray(q.gold_chunk_ids) ? q.gold_chunk_ids.filter(Boolean) : [];
    const goldFound = Boolean(q.gold_found && goldIds.length > 0);
    if (excludeSet.has(q.id)) {
      excludedIds.push(q.id);
      continue;
    }
    if (!goldFound) {
      missingGoldIds.push(q.id);
      perQuestionRanks[q.id] = null;
      continue;
    }
    const ranked = sortByFusedRank(q.candidates);
    const metrics = computeQuestionMetrics(ranked, new Set(goldIds));
    perQuestionRanks[q.id] = metrics.first_rank;
    evaluated.push({
      id: q.id,
      book: q.book || "unknown",
      lang: q.lang || "unknown",
      type: q.type || "unknown",
      gold_found: true,
      metrics,
    });
  }

  return {
    meta: {
      eval_mode: doc.eval_mode || "local",
      mode: doc.mode || "unknown",
      embed_model: doc.embed_model || "",
      pool: doc.pool || 50,
      context_lines_injected: doc.context_lines_injected || 0,
      total_questions: questions.length,
      gold_found: questions.filter(
        (q) => q.gold_found && Array.isArray(q.gold_chunk_ids) && q.gold_chunk_ids.length > 0,
      ).length,
      evaluated_questions: evaluated.length,
      missing_gold_ids: missingGoldIds,
      excluded_ids: excludedIds,
    },
    all: summarizeGroup(evaluated),
    by_type: Object.fromEntries(
      groupKeys(evaluated, (it) => it.type, TYPE_ORDER).map((k) => [
        k,
        summarizeGroup(evaluated.filter((it) => it.type === k)),
      ]),
    ),
    by_lang: Object.fromEntries(
      groupKeys(evaluated, (it) => it.lang, LANG_ORDER).map((k) => [
        k,
        summarizeGroup(evaluated.filter((it) => it.lang === k)),
      ]),
    ),
    by_book: Object.fromEntries(
      groupKeys(evaluated, (it) => it.book, BOOK_ORDER).map((k) => [
        k,
        summarizeGroup(evaluated.filter((it) => it.book === k)),
      ]),
    ),
    per_question: evaluated.map((it) => ({
      id: it.id,
      book: it.book,
      lang: it.lang,
      type: it.type,
      ...it.metrics,
    })),
    per_question_ranks: perQuestionRanks,
  };
}

export function diffAgainstRecordedRanks(recordedRanks, summary) {
  if (!recordedRanks || typeof recordedRanks !== "object") {
    return {
      compared: 0,
      rescued_r12: [],
      regressed_r12: [],
      rescued_r20: [],
      regressed_r20: [],
    };
  }
  const rescued_r12 = [];
  const regressed_r12 = [];
  const rescued_r20 = [];
  const regressed_r20 = [];
  let compared = 0;

  for (const item of summary.per_question) {
    if (!(item.id in recordedRanks)) continue;
    const baseRank = recordedRanks[item.id];
    const expRank = item.first_rank;
    compared += 1;
    const baseR12 = typeof baseRank === "number" && baseRank <= 12;
    const expR12 = typeof expRank === "number" && expRank <= 12;
    const baseR20 = typeof baseRank === "number" && baseRank <= 20;
    const expR20 = typeof expRank === "number" && expRank <= 20;

    if (!baseR12 && expR12) {
      rescued_r12.push({ id: item.id, book: item.book, lang: item.lang, type: item.type, base_rank: baseRank, exp_rank: expRank });
    } else if (baseR12 && !expR12) {
      regressed_r12.push({ id: item.id, book: item.book, lang: item.lang, type: item.type, base_rank: baseRank, exp_rank: expRank });
    }

    if (!baseR20 && expR20) {
      rescued_r20.push({ id: item.id, book: item.book, lang: item.lang, type: item.type, base_rank: baseRank, exp_rank: expRank });
    } else if (baseR20 && !expR20) {
      regressed_r20.push({ id: item.id, book: item.book, lang: item.lang, type: item.type, base_rank: baseRank, exp_rank: expRank });
    }
  }

  return { compared, rescued_r12, regressed_r12, rescued_r20, regressed_r20 };
}

function buildBootstrapSamples(n, iters, seed) {
  const rng = mulberry32(seed);
  const samples = new Array(iters);
  for (let b = 0; b < iters; b += 1) {
    const indices = new Int32Array(n);
    for (let i = 0; i < n; i += 1) {
      indices[i] = Math.floor(rng() * n);
    }
    samples[b] = indices;
  }
  return samples;
}

function evaluatePairedGroup(items) {
  const n = items.length;
  if (n === 0) {
    return { count: 0, baseline: {}, experiment: {}, diff: {} };
  }
  const samples = buildBootstrapSamples(n, BOOTSTRAP_ITERS, BOOTSTRAP_SEED);
  const baseline = {};
  const experiment = {};
  const diff = {};

  for (const metric of METRICS) {
    const baseVals = items.map((it) => it.baseline[metric]);
    const expVals = items.map((it) => it.experiment[metric]);
    const diffs = items.map((it, idx) => expVals[idx] - baseVals[idx]);

    const boot = new Array(BOOTSTRAP_ITERS);
    for (let b = 0; b < BOOTSTRAP_ITERS; b += 1) {
      const indices = samples[b];
      let sum = 0;
      for (let i = 0; i < n; i += 1) sum += diffs[indices[i]];
      boot[b] = sum / n;
    }
    boot.sort((a, b) => a - b);

    const ciLow = quantile(boot, 0.025);
    const ciHigh = quantile(boot, 0.975);
    const significant = ciLow > 0 ? "better" : ciHigh < 0 ? "worse" : "ns";

    baseline[metric] = round4(mean(baseVals));
    experiment[metric] = round4(mean(expVals));
    diff[metric] = {
      delta: round4(mean(diffs)),
      ci95_low: round4(ciLow),
      ci95_high: round4(ciHigh),
      significant,
    };
  }

  return {
    count: n,
    base_not_in_top50: items.filter((it) => it.baseline.recall_50 === 0).length,
    exp_not_in_top50: items.filter((it) => it.experiment.recall_50 === 0).length,
    baseline,
    experiment,
    diff,
  };
}

export function compareCandidateDocs(
  baseDoc,
  expDoc,
  { label = "Experiment", baseFile = "", expFile = "", includeNewlyFound = false } = {},
) {
  const expById = new Map((expDoc.questions || []).map((q) => [q.id, q]));
  const evaluated = [];
  const excludedIds = [];

  for (const bq of baseDoc.questions || []) {
    const eq = expById.get(bq.id);
    if (!eq) {
      throw new Error(`Question "${bq.id}" missing from experiment candidates`);
    }
    const baseGold = Array.isArray(bq.gold_chunk_ids) ? bq.gold_chunk_ids.filter(Boolean) : [];
    if (!bq.gold_found || baseGold.length === 0) {
      excludedIds.push(bq.id);
      continue;
    }
    const expGold = Array.isArray(eq.gold_chunk_ids) ? eq.gold_chunk_ids.filter(Boolean) : [];
    if (!eq.gold_found || expGold.length === 0) {
      throw new Error(
        `Question "${bq.id}" has gold_found=false in experiment candidates (denominator mismatch)`,
      );
    }

    const baseMetrics = computeQuestionMetrics(sortByFusedRank(bq.candidates), new Set(baseGold));
    const expMetrics = computeQuestionMetrics(sortByFusedRank(eq.candidates), new Set(expGold));

    evaluated.push({
      id: bq.id,
      book: bq.book || "unknown",
      lang: bq.lang || "unknown",
      type: bq.type || "unknown",
      baseline: baseMetrics,
      experiment: expMetrics,
    });
  }

  const all = evaluatePairedGroup(evaluated);
  const by_type = Object.fromEntries(
    groupKeys(evaluated, (it) => it.type, TYPE_ORDER).map((k) => [
      k,
      evaluatePairedGroup(evaluated.filter((it) => it.type === k)),
    ]),
  );
  const by_lang = Object.fromEntries(
    groupKeys(evaluated, (it) => it.lang, LANG_ORDER).map((k) => [
      k,
      evaluatePairedGroup(evaluated.filter((it) => it.lang === k)),
    ]),
  );
  const by_book = Object.fromEntries(
    groupKeys(evaluated, (it) => it.book, BOOK_ORDER).map((k) => [
      k,
      evaluatePairedGroup(evaluated.filter((it) => it.book === k)),
    ]),
  );

  const pickChanges = (metric, fromVal, toVal) =>
    evaluated
      .filter((it) => it.baseline[metric] === fromVal && it.experiment[metric] === toVal)
      .map((it) => ({
        id: it.id,
        book: it.book,
        type: it.type,
        lang: it.lang,
        base_rank: it.baseline.first_rank,
        exp_rank: it.experiment.first_rank,
      }));

  const report = {
    meta: {
      label,
      baseline_file: baseFile,
      experiment_file: expFile,
      total_questions: (baseDoc.questions || []).length,
      evaluated_questions: evaluated.length,
      excluded_ids: excludedIds,
      bootstrap_iters: BOOTSTRAP_ITERS,
      bootstrap_seed: BOOTSTRAP_SEED,
      generated_at: new Date().toISOString(),
    },
    all,
    by_type,
    by_lang,
    by_book,
    rescued_r12: pickChanges("recall_12", 0, 1),
    regressed_r12: pickChanges("recall_12", 1, 0),
    rescued_r20: pickChanges("recall_20", 0, 1),
    regressed_r20: pickChanges("recall_20", 1, 0),
    per_question: evaluated.map((it) => ({
      id: it.id,
      book: it.book,
      lang: it.lang,
      type: it.type,
      base_rank: it.baseline.first_rank,
      exp_rank: it.experiment.first_rank,
      base_r12: it.baseline.recall_12,
      exp_r12: it.experiment.recall_12,
      base_r20: it.baseline.recall_20,
      exp_r20: it.experiment.recall_20,
    })),
  };

  if (includeNewlyFound) {
    report.unpaired_experiment = summarizeCandidates(expDoc);
  }
  return report;
}

export function fmtPct(v) {
  return v === null || v === undefined ? "—" : `${(v * 100).toFixed(1)}%`;
}

function fmtDeltaPct(expVal, d) {
  const sign = d.delta > 0 ? "+" : "";
  const mark = d.significant === "better" ? " *" : d.significant === "worse" ? " !" : "";
  return `${fmtPct(expVal)} (${sign}${(d.delta * 100).toFixed(1)}pp [${(d.ci95_low * 100).toFixed(1)}, ${(d.ci95_high * 100).toFixed(1)}]${mark})`;
}

function fmtDeltaScore(expVal, d) {
  const sign = d.delta > 0 ? "+" : "";
  const mark = d.significant === "better" ? " *" : d.significant === "worse" ? " !" : "";
  return `${expVal.toFixed(4)} (${sign}${d.delta.toFixed(4)} [${d.ci95_low.toFixed(4)}, ${d.ci95_high.toFixed(4)}]${mark})`;
}

function renderPairedGroupTable(title, groups) {
  const lines = [
    `## ${title}`,
    "",
    "| 分组 | 题数 | Gold∉50 (前→后) | Recall@6 | Recall@12 | Recall@20 | Recall@50 | MRR@12 |",
    "| --- | ---: | :---: | --- | --- | --- | --- | --- |",
  ];
  for (const [k, g] of Object.entries(groups)) {
    lines.push(
      `| ${k} | ${g.count} | ${g.base_not_in_top50} → ${g.exp_not_in_top50} | ${fmtPct(g.baseline.recall_6)} → ${fmtDeltaPct(g.experiment.recall_6, g.diff.recall_6)} | ${fmtPct(g.baseline.recall_12)} → ${fmtDeltaPct(g.experiment.recall_12, g.diff.recall_12)} | ${fmtPct(g.baseline.recall_20)} → ${fmtDeltaPct(g.experiment.recall_20, g.diff.recall_20)} | ${fmtPct(g.baseline.recall_50)} → ${fmtDeltaPct(g.experiment.recall_50, g.diff.recall_50)} | ${g.baseline.mrr_12.toFixed(4)} → ${fmtDeltaScore(g.experiment.mrr_12, g.diff.mrr_12)} |`,
    );
  }
  return lines.join("\n");
}

function renderSummaryGroupTable(title, groups) {
  const lines = [
    `### ${title}`,
    "",
    "| 分组 | 题数 | Gold∉50 | Recall@6 | Recall@12 | Recall@20 | Recall@50 | MRR@12 | nDCG@12 |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const [k, g] of Object.entries(groups)) {
    lines.push(
      `| ${k} | ${g.count} | ${g.not_in_top50} | ${fmtPct(g.recall_6)} | ${fmtPct(g.recall_12)} | ${fmtPct(g.recall_20)} | ${fmtPct(g.recall_50)} | ${g.mrr_12.toFixed(4)} | ${g.ndcg_12.toFixed(4)} |`,
    );
  }
  return lines.join("\n");
}

export function renderSummaryMarkdown(summary, label = "Recall Eval") {
  const { meta, all, by_type, by_lang, by_book } = summary;
  return [
    `# 召回率评测报告：${label}`,
    "",
    `- **模式**：\`${meta.eval_mode}\` / \`${meta.mode}\`（embed=\`${meta.embed_model || "none"}\`, pool=${meta.pool}, context_injected=${meta.context_lines_injected}）`,
    `- **有效题数**：${meta.evaluated_questions} / ${meta.total_questions}（\`gold_found\`=${meta.gold_found}/${meta.total_questions}；缺失：${meta.missing_gold_ids.join(", ") || "无"}；排除：${meta.excluded_ids.join(", ") || "无"}）`,
    "",
    "| 指标 | Recall@6 | Recall@12 | Recall@20 | Recall@50 | MRR@12 | nDCG@12 | Gold∉50 |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    `| ${label} | ${fmtPct(all.recall_6)} | ${fmtPct(all.recall_12)} | ${fmtPct(all.recall_20)} | ${fmtPct(all.recall_50)} | ${all.mrr_12.toFixed(4)} | ${all.ndcg_12.toFixed(4)} | ${all.not_in_top50} |`,
    "",
    renderSummaryGroupTable("按题型分组（type）", by_type),
    "",
    renderSummaryGroupTable("按提问语言分组（lang）", by_lang),
    "",
    renderSummaryGroupTable("按书籍分组（book）", by_book),
    "",
  ].join("\n");
}

export function renderCompareMarkdown(report) {
  const { meta, all, by_type, by_lang, by_book, rescued_r12, regressed_r12, rescued_r20, regressed_r20 } = report;
  const fmtList = (list) =>
    list.map((r) => `\`${r.id}\`(#${r.base_rank ?? ">50"}→#${r.exp_rank ?? ">50"})`).join(", ") || "无";
  const lines = [
    `# 检索改法对比评测：${meta.label}`,
    "",
    `- **有效配对题数**：${meta.evaluated_questions} / ${meta.total_questions}（排除基线 \`gold_found=false\`：${meta.excluded_ids.join(", ") || "无"}）`,
    `- **Bootstrap**：配对重采样 ${meta.bootstrap_iters} 次，固定种子 \`${meta.bootstrap_seed}\`，95% CI（\`*\` 显著提升，\`!\` 显著下降）`,
    `- **Recall@12**：**${fmtPct(all.baseline.recall_12)} → ${fmtDeltaPct(all.experiment.recall_12, all.diff.recall_12)}**（救回 ${rescued_r12.length}：${fmtList(rescued_r12)}；回退 ${regressed_r12.length}：${fmtList(regressed_r12)}）`,
    `- **Recall@20**：**${fmtPct(all.baseline.recall_20)} → ${fmtDeltaPct(all.experiment.recall_20, all.diff.recall_20)}**（救回 ${rescued_r20.length}：${fmtList(rescued_r20)}；回退 ${regressed_r20.length}：${fmtList(regressed_r20)}）`,
    "",
    "## 总表",
    "",
    "| 配置 | Recall@6 | Recall@12 | Recall@20 | Recall@50 | MRR@12 | nDCG@12 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    `| Baseline | ${fmtPct(all.baseline.recall_6)} | ${fmtPct(all.baseline.recall_12)} | ${fmtPct(all.baseline.recall_20)} | ${fmtPct(all.baseline.recall_50)} | ${all.baseline.mrr_12.toFixed(4)} | ${all.baseline.ndcg_12.toFixed(4)} |`,
    `| ${meta.label} | ${fmtDeltaPct(all.experiment.recall_6, all.diff.recall_6)} | ${fmtDeltaPct(all.experiment.recall_12, all.diff.recall_12)} | ${fmtDeltaPct(all.experiment.recall_20, all.diff.recall_20)} | ${fmtDeltaPct(all.experiment.recall_50, all.diff.recall_50)} | ${fmtDeltaScore(all.experiment.mrr_12, all.diff.mrr_12)} | ${fmtDeltaScore(all.experiment.ndcg_12, all.diff.ndcg_12)} |`,
    "",
    renderPairedGroupTable("按题型分组（type）", by_type),
    "",
    renderPairedGroupTable("按提问语言分组（lang）", by_lang),
    "",
    renderPairedGroupTable("按书籍分组（book）", by_book),
    "",
  ];
  if (report.unpaired_experiment) {
    lines.push(renderSummaryMarkdown(report.unpaired_experiment, `${meta.label}（全量）`));
  }
  return lines.join("\n");
}

function usage() {
  console.error(
    [
      "Usage:",
      "  node scripts/recall-eval/compare-candidates.mjs <baseline-candidates.json> <exp-candidates.json> <out-dir> [--label <name>] [--include-newly-found]",
      "  node scripts/recall-eval/compare-candidates.mjs --summary <candidates.json> [--out-dir <dir>] [--label <name>]",
    ].join("\n"),
  );
  process.exit(1);
}

function main() {
  const args = process.argv.slice(2);
  let label = "Experiment";
  let summaryFile = "";
  let outDir = "";
  let includeNewlyFound = false;
  const positional = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--label" && i + 1 < args.length) {
      label = args[++i];
    } else if (arg === "--summary" && i + 1 < args.length) {
      summaryFile = args[++i];
    } else if (arg === "--out-dir" && i + 1 < args.length) {
      outDir = args[++i];
    } else if (arg === "--include-newly-found") {
      includeNewlyFound = true;
    } else if (arg === "-h" || arg === "--help") {
      usage();
    } else {
      positional.push(arg);
    }
  }

  if (summaryFile) {
    const doc = JSON.parse(fs.readFileSync(summaryFile, "utf8"));
    const summary = summarizeCandidates(doc);
    const md = renderSummaryMarkdown(summary, label);
    if (outDir) {
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
      fs.writeFileSync(path.join(outDir, "summary.md"), md, "utf8");
      console.log(`[compare] wrote ${path.join(outDir, "summary.json")} and summary.md`);
    } else {
      console.log(md);
    }
    return;
  }

  if (positional.length < 3) usage();
  const [basePath, expPath, targetOutDir] = positional;
  const baseDoc = JSON.parse(fs.readFileSync(basePath, "utf8"));
  const expDoc = JSON.parse(fs.readFileSync(expPath, "utf8"));
  const report = compareCandidateDocs(baseDoc, expDoc, {
    label,
    baseFile: basePath,
    expFile: expPath,
    includeNewlyFound,
  });

  fs.mkdirSync(targetOutDir, { recursive: true });
  const jsonOut = path.join(targetOutDir, "compare.json");
  const mdOut = path.join(targetOutDir, "compare.md");
  fs.writeFileSync(jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  fs.writeFileSync(mdOut, renderCompareMarkdown(report), "utf8");

  console.log(`[compare] wrote ${jsonOut}`);
  console.log(`[compare] wrote ${mdOut}`);
  console.log(
    `[compare] Recall@12: ${fmtPct(report.all.baseline.recall_12)} -> ${fmtDeltaPct(report.all.experiment.recall_12, report.all.diff.recall_12)} | Recall@20: ${fmtPct(report.all.baseline.recall_20)} -> ${fmtDeltaPct(report.all.experiment.recall_20, report.all.diff.recall_20)}`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
