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
  - 前端引用打包：不再镜像，直接 import App 的 `src/services/aiHandoff.ts`（各入口共用的交接包工厂和 `quotedContextBlock`）；仍镜像的只剩 `useAiChat.ts::messageContentForApi` 的拼接顺序和 `ChatDetailView.tsx` 的书目信息
  - 后端路由与提示词（仍走镜像的部分）：`routing.rs::classify_chat_route` / `is_single_word_lookup` / `is_vocabulary_request`、`chat.rs::build_chat_system_content` / `append_chat_route_instructions`、`prompt.rs::book_reference_block`、`learning_card.rs`、`translation.rs`、`xray.rs`
  - 后端真实 Rust 产出（已删掉对应镜像，不再维护 Node 侧副本）：`pregloss.rs`、`sentence_gloss.rs`、`weave.rs`（仅在 `--rust-prompts` 下校验；纯 Node 跑法中标记为 `需 --rust-prompts`）
- **当前差距（后续通过方案 1 统一上下文层 + Rust CLI 桥接消除）**：
  1. Rust `#[tauri::command]` 强耦合 `tauri::AppHandle` 与 `State<Db>/<Secrets>`，Node 侧无法直接 FFI 调用；当前通过 `prompt-builder.mjs` 按行镜像。
  2. SQLite FTS5 BM25 与向量混合检索在脚本中以按章节+关键词过滤模拟，不测真实 embedding 召回排序（该部分由 `src-tauri/src/ai/grounding/context.rs` 的 `#[ignore]` 基准测试覆盖）。
  3. 跨书例句 `quotes` 与查词记忆 `lookupMemory` 来自 `scenarios.json` 固定夹具，不读取本地 `lantern.db`。

## 讨论类与后台阅读辅助场景读 App 真代码（Rust 组装层）

`ai_chat`、右键引用、查词卡问 AI、解释追问、讨论页这五类讨论场景（`assemble_chat`），以及预注（`pregloss`）、难句释义（`sentence_gloss`）、中文替换（`weave`）三类后台阅读辅助场景（S21–S23、S26，走真实 `ensure_chunks`），后端提示词由 App 自己的 Rust 代码与 `src-tauri/src/commands/ai/context/` 产出：

```bash
node scripts/ai-eval/run-eval.mjs --emit-requests /tmp/req.json   # 前端打包后的请求 + 后台阅读辅助请求
cd src-tauri && LANTERN_EVAL_REQUESTS=/tmp/req.json LANTERN_EVAL_OUT=/tmp/prompts.json \
  cargo test --lib commands::ai::context::eval -- --ignored       # 导入夹具书、建索引、真组装
cd .. && node scripts/ai-eval/run-eval.mjs --dry-run --fail-on-defect --rust-prompts /tmp/prompts.json
```

CI 的 Backend 作业每个 PR 都跑这一套；真模型评测（`ai-eval-live.yml`）也用 Rust 产出的提示词。
没有网络：意图消歧和向量检索按「没有结果」走（App 里它们失败时也这样退回）；后台阅读辅助以捕获回调拦截首次发出给模型的消息（不写缓存、不调网络）。

前端打包（引用块、查词卡摘要、focusWord、中文替换的原中文）由 `aiHandoff.ts` 的工厂产出，
`prompt-builder.mjs` 直接 import（Node 22.18+ 默认去类型运行 `.ts`）。预注、难句、中文替换的镜像已删除，
纯 Node 跑法（`npm run eval:ai`）里会记为 `需 --rust-prompts`，由 `--rust-prompts` 跑法负责断言。
其余入口（查词卡、翻译、X-Ray）仍在 `prompt-builder.mjs` 镜像里；这些入口迁进组装层时，
同一个 PR 把它们的场景改走 Rust、删掉对应镜像。在那之前，改了这些入口的提示词，PR 里要同步改镜像。

## 真模型评测（攒批）

`batch-verify.yml` 每批调用 `ai-eval-live.yml`：`run-eval.mjs --live --gate`。硬门槛：不准有回答说「没提供上下文」、不准漏剧透词（都要 0），关键词命中率 ≥ 90%；仍标 `expectedDefect` 的场景不计入。需要仓库 secret `LANTERN_EVAL_KEY`（测试专用 key），`LANTERN_EVAL_BASE_URL`、`LANTERN_EVAL_MODEL` 选接口和模型；没有 key 时跳过并提示。报告 JSON 上传为 `ai-eval-live` 附件。本地：`--live --gate --out report.json`。
