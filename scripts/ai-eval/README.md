# Lantern AI Context & Linkage Regression Eval (`scripts/ai-eval/`)

用于对 Lantern 各 AI 入口的**上下文组装质量**、**跨入口联动**和**防剧透边界**做可重复回归评测。所有场景均基于仓库内 `tests/fixtures/` 中的公开测试书（`weave-lamp.txt/.epub`、`pregloss-usher.txt/.epub`、`real-mixed.txt/.epub`、`minimal-text.pdf`），零外部依赖。

## 快速运行

```bash
# 1. Dry-run（无需 API key，不联网，打印组装提示词并执行 promptChecks 静态断言）
node scripts/ai-eval/run-eval.mjs --dry-run

# 2. 查看单个场景的完整组装提示词
node scripts/ai-eval/run-eval.mjs --dry-run --scenario S04 --full-prompt

# 3. 机器可读 JSON 输出 / CI 严格模式（未标记的断言失败或过期 expectedDefect 返回非零退出码）
node scripts/ai-eval/run-eval.mjs --dry-run --json
node scripts/ai-eval/run-eval.mjs --dry-run --fail-on-defect
npm run eval:ai

# 4. 真模型评测（仅本地/夜间攒批，不写入任何密钥文件）
LANTERN_EVAL_KEY="<your-key>" \
LANTERN_EVAL_MODEL="deepseek-chat" \
LANTERN_EVAL_BASE_URL="https://api.deepseek.com/v1" \
node scripts/ai-eval/run-eval.mjs --live --fail-on-defect
```

## `expectedDefect` 与 `defectRef` 约定

为了在不阻塞检查的前提下持续追踪已知待修缺陷，`scenarios.json` 中尚未修复的场景可以标记：

```json
"expectedDefect": true,
"defectRef": "#2"
```

- **当前仍失败**：在 `--fail-on-defect` 模式下仅打印「已知缺陷」（不计入 `FAIL`，不导致非零退出）。
- **已全部通过**：打印「已修好，请删掉 expectedDefect 标记」并以退出码 `1` 失败，强制要求在修复 PR 中同步移除 `expectedDefect`（及对应的 `defectRef` / `knownDefect`），把该场景转为正式回归门禁。
- **未标记 `expectedDefect` 的场景失败**：按普通 `FAIL` 处理，在 `--fail-on-defect` 下返回退出码 `1`。

## 与 App 真实上下文组装的对齐与差距

- **已精确镜像**：
  - 前端引用打包：`useAiChat.ts::messageContentForApi`、`Reader.tsx::onQuote`、`LearningCardController.tsx::onAction("ask_ai")`、`ExplainPopover.tsx`、`ChatDetailView.tsx`、`focus-word.ts`
  - 后端路由与提示词：`routing.rs::classify_chat_route` / `is_single_word_lookup` / `is_vocabulary_request`、`chat.rs::build_chat_system_content` / `append_chat_route_instructions`、`prompt.rs::book_reference_block`、`learning_card.rs`、`translation.rs`、`xray.rs`、`pregloss.rs`、`weave.rs`、`sentence_gloss.rs`
- **当前差距（后续通过方案 1 统一上下文层 + Rust CLI 桥接消除）**：
  1. Rust `#[tauri::command]` 强耦合 `tauri::AppHandle` 与 `State<Db>/<Secrets>`，Node 侧无法直接 FFI 调用；当前通过 `prompt-builder.mjs` 按行镜像。
  2. SQLite FTS5 BM25 与向量混合检索在脚本中以按章节+关键词过滤模拟，不测真实 embedding 召回排序（该部分由 `src-tauri/src/ai/grounding/context.rs` 的 `#[ignore]` 基准测试覆盖）。
  3. 跨书例句 `quotes` 与查词记忆 `lookupMemory` 来自 `scenarios.json` 固定夹具，不读取本地 `lantern.db`。

## 修 AI 上下文的 PR 要同步改镜像

`prompt-builder.mjs` 是按行镜像 Rust/前端的提示词组装，不调用真代码。所以改了 `routing.rs`、`chat.rs`、引用打包等逻辑的 PR，要在同一个 PR 里把对应镜像一起改掉，并删掉修好场景的 `expectedDefect`；否则 `npm run eval:ai` 会一直把它当已知缺陷。等统一上下文组装层提供 `assemble_for_eval` 后，评测改为直接调用 Rust 输出，镜像删除。

## 真模型评测（攒批）

`batch-verify.yml` 每批调用 `ai-eval-live.yml`：`run-eval.mjs --live --gate`。硬门槛：不准有回答说「没提供上下文」、不准漏剧透词（都要 0），关键词命中率 ≥ 90%；仍标 `expectedDefect` 的场景不计入。需要仓库 secret `LANTERN_EVAL_KEY`（测试专用 key），`LANTERN_EVAL_BASE_URL`、`LANTERN_EVAL_MODEL` 选接口和模型；没有 key 时跳过并提示。报告 JSON 上传为 `ai-eval-live` 附件。本地：`--live --gate --out report.json`。
