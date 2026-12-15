# Lantern 90 题召回率本机回归门禁（`scripts/recall-eval/`）

用于在本机对 Lantern **真实产品检索管线**做可重复的 90 题召回率回归门禁评测，防止检索、切分、FTS、向量或融合改动引起召回回退。

- **只测真实产品代码**：Rust 测试入口 [`src-tauri/src/ai/grounding/recall_gate.rs`](../../src-tauri/src/ai/grounding/recall_gate.rs)（`#[cfg(test)]` + `#[ignore]`）直接调用产品函数 `index::ensure_index` →（可选注入本地 `context_line` 缓存并调 `index::ensure_fts_current` 重建 FTS）→ `vector::ensure_embeddings` → 单查询路径（`retrieve::lexical_ranks_with_limit` + `vector::query_embedding` + `vector::vector_ranks` + `vector::rrf_merge`）或改写缓存路径（`query_rewrite::sanitize_rewrite` + `query_rewrite::query_embeddings_batch` + `query_rewrite::rank_hybrid_multi`），不复制检索逻辑。
- **零云端调用、零密钥**：不调用任何云端大模型，不读取或写入任何 API Key。
- **零仓库膨胀**：三本 Project Gutenberg 公版 EPUB（约 1.2 MB）不提交进仓库，由 [`fetch-books.mjs`](./fetch-books.mjs) 按固定 SHA-256 校验缓存到 `~/.cache/lantern-recall-eval/books/`。

## 目录结构

| 文件 | 作用 |
| --- | --- |
| [`questions.json`](./questions.json) | 90 题评测集（3 本公版英文书 × 30 题；45 中问英 + 45 英问英；含 27 道无专有名词难题） |
| [`QUESTIONS.md`](./QUESTIONS.md) | 题型比例、出题规范与 `gold` 摘录约束 |
| [`fetch-books.mjs`](./fetch-books.mjs) | 按 SHA-256 校验从本地缓存、GitHub Release `test-assets-v1` 或 Project Gutenberg 拉取三本 EPUB |
| [`compare-candidates.mjs`](./compare-candidates.mjs) | 计算 Recall@6/12/20/50、MRR@12、nDCG@12、按题型/语言/书目分组，以及配对 Bootstrap 95% CI |
| [`run-recall-gate.mjs`](./run-recall-gate.mjs) | 一键门禁运行脚本（自动管理本机 `llama-server :8093` 启停、经 `mac-ci-turn` 调 Rust、支持 `--rewrite-cache`、校验 `baselines.json`） |
| [`generate-rewrite-cache.mjs`](./generate-rewrite-cache.mjs) | 零云端密钥的本机盲书 `T+K+H` 改写缓存生成脚本（复用生产 `unified_intent_rewrite_messages` 提示词并显式关思考，输出延迟 p50/p90 与改写缓存 JSON） |
| [`baselines.json`](./baselines.json) | 当前锁定基线（`local` / `full` / `local_rewrite` / `full_rewrite`）、逐题基线排名与门禁阈值 |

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

### 3.1 启用盲书查询改写与 Multi-Query RRF（`--rewrite-cache`）

先用本机已有的 OpenAI 兼容模型（显式关思考，如 Splash / `llama-server`，**不读取云端 API 密钥**）生成 90 题盲书 `T+K+H` 改写缓存，再传给 `--rewrite-cache`（可搭配 `--mode full` 或 `--mode local`，脚本自动匹配 `full_rewrite` / `local_rewrite` 门禁档位）：

```bash
# 生成本机盲书 T+K+H 改写缓存（严格不传书名/作者/正文）
node scripts/recall-eval/generate-rewrite-cache.mjs \
  --url http://127.0.0.1:8094/v1/chat/completions \
  --model mlx-community/Qwen4-35B-A3B-4bit \
  --out /tmp/recall-eval/rewrite-cache-blind.json

# 跑完整上下文 + 盲书改写门禁（走真实 query_rewrite::rank_hybrid_multi）
node scripts/recall-eval/run-recall-gate.mjs \
  --mode full \
  --context-cache /path/to/context-cache.json \
  --rewrite-cache /tmp/recall-eval/rewrite-cache-blind.json

# 自适应模式（无云端快模型时先跑原问首轮检索，仅在首轮偏弱时触发改写再检索）
node scripts/recall-eval/run-recall-gate.mjs \
  --mode full \
  --context-cache /path/to/context-cache.json \
  --rewrite-cache /tmp/recall-eval/rewrite-cache-blind.json \
  --adaptive-rewrite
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

## 门禁阈值说明（方案 2 锁定基线）

- [`baselines.json`](./baselines.json) 的 `modes.local`、`modes.full`、`modes.local_rewrite`、`modes.full_rewrite` 记录当前仓库实测基线与激活门禁（低于任一阈值返回退出码 `1` 并列出回退题 ID）：
  - `local`（纯本地，零 LLM 调用，含 WP-2.1 章节先验与 FTS 权重）：`gold_found >= 90`、`Recall@12 >= 77.0%`（实测 `77.8%`）、`Recall@20 >= 87.0%`（实测 `88.9%`）、`MRR@12 >= 0.42`
  - `full`（含本地 `context-cache.json`，零提问 LLM 调用）：`gold_found >= 90`、`Recall@12 >= 90.0%`（实测 `90.0%`）、`Recall@20 >= 94.0%`、`Recall@50 >= 100.0%`、`Gold∉50 == 0`、`MRR@12 >= 0.55`
  - `full_rewrite`（`full` + 本机真实盲书 `Qwen4-35B-A3B-4bit` `T+K+H` 改写缓存，C2 多路权重）：`gold_found >= 90`、`Recall@12 >= 94.0%`（实测 `94.4%`，中文 `100.0%` / 英文 `88.9%`，0 回退）、`Recall@20 >= 94.0%`（实测 `94.4%`）、`Recall@50 >= 100.0%`、`Gold∉50 == 0`、`MRR@12 >= 0.57`（实测 `0.5860`）
  - `local_rewrite`（`local` + 同套盲书改写缓存，C2 多路权重）：`gold_found >= 90`、`Recall@12 >= 82.0%`（实测 `83.3%`，中文 `88.9%` / 英文 `77.8%`，0 回退）、`Recall@20 >= 87.0%`（实测 `87.8%`）、`MRR@12 >= 0.44`（实测 `0.4548`）
