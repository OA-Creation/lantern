# Lantern 90 题召回率本机回归门禁（`scripts/recall-eval/`）

用于在本机对 Lantern **真实产品检索管线**做可重复的 90 题召回率回归门禁评测，防止检索、切分、FTS、向量或融合改动引起召回回退。

- **只测真实产品代码**：Rust 测试入口 [`src-tauri/src/ai/grounding/recall_gate.rs`](../../src-tauri/src/ai/grounding/recall_gate.rs)（`#[cfg(test)]` + `#[ignore]`）直接调用产品函数 `index::ensure_index` →（可选注入本地 `context_line` 缓存并调 `index::ensure_fts_current` 重建 FTS）→ `vector::ensure_embeddings` → `retrieve::lexical_ranks_with_limit(..., pool=50, None)` + `vector::query_embedding` + `vector::vector_ranks(..., pool=50, None)` + `vector::rrf_merge`，不复制检索逻辑。
- **零云端调用、零密钥**：不调用任何云端大模型，不读取或写入任何 API Key。
- **零仓库膨胀**：三本 Project Gutenberg 公版 EPUB（约 1.2 MB）不提交进仓库，由 [`fetch-books.mjs`](./fetch-books.mjs) 按固定 SHA-256 校验缓存到 `~/.cache/lantern-recall-eval/books/`。

## 目录结构

| 文件 | 作用 |
| --- | --- |
| [`questions.json`](./questions.json) | 90 题评测集（3 本公版英文书 × 30 题；45 中问英 + 45 英问英；含 27 道无专有名词难题） |
| [`QUESTIONS.md`](./QUESTIONS.md) | 题型比例、出题规范与 `gold` 摘录约束 |
| [`fetch-books.mjs`](./fetch-books.mjs) | 按 SHA-256 校验从本地缓存、GitHub Release `test-assets-v1` 或 Project Gutenberg 拉取三本 EPUB |
| [`compare-candidates.mjs`](./compare-candidates.mjs) | 计算 Recall@6/12/20/50、MRR@12、nDCG@12、按题型/语言/书目分组，以及配对 Bootstrap 95% CI |
| [`run-recall-gate.mjs`](./run-recall-gate.mjs) | 一键门禁运行脚本（自动管理本机 `llama-server :8093` 启停、经 `mac-ci-turn` 调 Rust、校验 `baselines.json`） |
| [`baselines.json`](./baselines.json) | 当前锁定基线、逐题基线排名，以及 WP-5 合入后目标门禁阈值 |

## 快速运行

以下命令均在仓库根目录执行，产物默认写入 `/tmp/lantern-recall-gate/<mode>-<timestamp>/`（不污染工作树）。Node 脚本只用内置模块，无需额外依赖。

### 1. 准备三本公版书（首次运行自动触发，也可手动预拉）

```bash
# 从 Release test-assets-v1 或 Project Gutenberg 拉取到 ~/.cache/lantern-recall-eval/books/
node scripts/recall-eval/fetch-books.mjs

# 离线从已有本地目录复制并校验 SHA-256
node scripts/recall-eval/fetch-books.mjs --local-dir /path/to/existing/books --offline
```

### 2. 日常纯本地门禁（`--mode local`，零 API 费、~1–2 分钟）

不注入 `context_line`，使用本机 `Qwen3-Embedding-0.6B-Q8_0`（优先复用已运行的 `127.0.0.1:8093`；若未启动则自动从 `~/.cache/huggingface/hub/models--Qwen--Qwen3-Embedding-0.6B-GGUF` 无头拉起 `llama-server` 并在 `finally` 停止）：

```bash
node scripts/recall-eval/run-recall-gate.mjs --mode local
```

若本机已有三本书目录且想完全离线运行：

```bash
node scripts/recall-eval/run-recall-gate.mjs --mode local --books-dir /path/to/books --offline
```

### 3. 完整上下文门禁（`--mode full`，使用本地缓存文件、零云端调用）

传入本机已生成的 `context-cache.json`（每块一句上下文说明缓存），注入临时库并经真实 `ensure_fts_current` + `ensure_embeddings` 评测：

```bash
node scripts/recall-eval/run-recall-gate.mjs \
  --mode full \
  --context-cache /path/to/context-cache.json
```

### 4. 离线自检与两次产物配对对比

```bash
# 仅校验题集、基线配置与指标计算（不启模型、不跑 Cargo，耗时 < 100 ms）
node scripts/recall-eval/run-recall-gate.mjs --self-test

# 复用已导出的 candidates.json 重新核对门禁（如校验 WP-5 目标门禁）
node scripts/recall-eval/run-recall-gate.mjs --mode local --candidates /tmp/run/candidates.json --use-target-gate

# 对两次运行的 candidates.json 做配对 Bootstrap 95% CI 对比
node scripts/recall-eval/compare-candidates.mjs \
  /tmp/baseline/candidates.json \
  /tmp/experiment/candidates.json \
  /tmp/compare-out \
  --label "my-change" \
  --include-newly-found
```

## 门禁阈值与 WP-5 合入后更新说明

- [`baselines.json`](./baselines.json) 的 `modes.local` / `modes.full` 记录当前仓库实测基线与当前激活门禁（低于任一阈值返回退出码 `1` 并列出回退题 ID）。
- `post_wp5_targets` 预存完整方案 1（WP-1 ~ WP-5 全部合入）后的目标门禁线：
  - `local`（对应 `E4b(rrf10)`）：`gold_found >= 90`、`Recall@12 >= 76.0%`、`Recall@20 >= 84.0%`、`MRR@12 >= 0.42`
  - `full`（对应 `E5(rrf10)`）：`gold_found >= 90`、`Recall@12 >= 87.0%`、`Recall@20 >= 94.0%`、`Recall@50 >= 100.0%`、`Gold∉50 == 0`、`MRR@12 >= 0.52`
- WP-5 合入后，重跑 `--mode local` 与 `--mode full --context-cache <path>` 并将 `modes.*.recorded` 与 `modes.*.gate` 提升至 `post_wp5_targets` 锁定。
