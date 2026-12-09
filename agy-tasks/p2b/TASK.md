# P2b 续做任务单（给 Antigravity）

在分支 `claude/project-thread-vg6x0m`（已推，基于 main dc43ace）上接着做。先读：
- AGENTS.md、docs/impls/ai-context-layer.md、scripts/ai-eval/README.md
- 下面「原任务单要点」
- 本分支已完成的提交 03e80d9：`git show --stat 03e80d9`

## 已做完（不要重做，不要改动这些逻辑）
- `src-tauri/src/commands/ai/context/retrieval.rs`：`retrieve_for_question`，讨论改调它（讨论提示词已比对逐字不变）。
- X-Ray（xray.rs）：拆出 `assemble_xray(db, env, XrayEnvelope)`，改用共用检索，预算=RETRIEVAL_BUDGET_TOKENS；截止读法改成讨论口径（TXT 取 end、EPUB 锚视口末尾），找不到仍从严。
- 本章人物（spoiler.rs `live_position_cutoff`）：同上口径。
- 翻译（translation.rs）：`assemble_translation`，段落挪进 user 的 `[Surrounding text]`/`[Selected text]` 块，加 `[Character names]` 译名表；5 条新测试已过。
- 唯一改动的旧断言：xray.rs `text_safe_cutoff_keeps_the_exact_character_boundary` 123→130（需求变更，Claude 已审）。

## 要做
1. 修失败的新测试 `commands::ai::context::retrieval::tests::a_name_from_the_alias_table_finds_the_person_under_the_cutoff`：先查清为什么「达西」经别名展开后检索不到 section 0 的 "Mr. Darcy walked into the room…" 块（看 retrieval_queries / grounding::retrieve 的 FTS 查询怎么用展开后的词）。如果是测试夹具不对，改夹具；如果是 retrieve_for_question 的 bug，修代码。**不要放宽断言**，查不清就停手写进 RESULT.md。
2. 评测改走 Rust（只改 `context/eval.rs`、`scripts/ai-eval/*`）：
   - eval.rs 的请求加 `entry` 字段；`entry == "translation"` 调 `crate::commands::translation::assemble_translation`，`entry == "xray"` 调 `assemble_xray`（用文件里已有的 OfflineEnv）；输出和讨论一样 `{route, spoilerGuardActive, messages}`（route 分别填 `ai_translate_passage`、`ai_xray`）。
   - prompt-builder.mjs：`chatRequestFor` 对 translation、xray 也产出请求（带 entry、selection 文本/句子、viewportText、location.cfi）；删掉 `buildTranslationAssembly`、`buildXrayAssembly` 两个 JS 镜像及 assemblePrompt 里对应分支，README 对应句子同步。
   - scenarios.json：S07 的 mustContain 把 "Full paragraph for context" 换成 "[Surrounding text]"；S15 加 mustNotContain「第二章 抽屉」和「刻着」（截止后的内容不出现）。
3. 验收（全部要过，在 Mac 上用 `mac-ci-turn` 跑 cargo）：
   - `cd src-tauri && cargo clippy --all-targets --all-features -- -D warnings`
   - `cargo test --all-features --lib -- commands::ai commands::translation ai::grounding`
   - 评测桥三步（README「讨论类场景读 App 真代码」），`--rust-prompts` 下 24/24；`npm run eval:ai` 24/24
   - `npm run lint`、`npm run check:docs`
   - 讨论场景提示词与改前逐字一致：改前文件在 `agy-tasks/p2b/prompts-before.json`（本分支里；只比讨论类 14 个场景）。

## 规矩
- 不准改或删已有测试、不准加 skip/ignore；冲突就停下写进 RESULT.md。
- 只准改：translation.rs、xray.rs、person_aliases.rs、spoiler.rs、context/retrieval.rs、context/eval.rs、scripts/ai-eval/*、测试。
- 不推送、不提交（Claude 验收后提交）。单轮 ≤30 分钟，前 10 分钟先在输出目录写部分结果。
- 完成后用中文写 RESULT.md：改了什么、每条验收命令的结果。

## 原任务单要点
# 阶段 3 任务单通用规矩（每份都适用）

前提：P1（PR #429，组装层 `src-tauri/src/commands/ai/context/` + 评测桥）已合入 main；在最新 main 上开分支。
先读：AGENTS.md；docs/impls/ai-context-layer.md；scripts/ai-eval/README.md；本任务「先读」列的文件。不要通读仓库。

- 迁移「只搬不改」：除本任务点名的修复外，提示词逐字不变。做法：改前先跑一遍评测桥存 prompts-before.json，改后再跑，逐场景 diff，差异只能是点名的修复，写进 PR 说明。
- 本入口的场景改走 Rust：在 `context/eval.rs` 给该入口加 `assemble_<entry>` 分支（请求里带 `entry` 字段），`prompt-builder.mjs` 的 `chatRequestFor` 改成按 entry 产出请求，删掉该入口的 JS 镜像函数。
- 先写失败的测试，再改。**不准改或删已有测试，不准加 skip/ignore**；冲突就停手写进 RESULT.md（Claude 判断后放行）。
- 网络调用（模型、embedding）一律经 env trait，评测和单测不需要 key。
- 用户可见文字走 i18n（en.json/zh.json，按字母序插入）。
- 验收命令（全部要过）：
  - `cargo clippy --all-targets --all-features -- -D warnings`（在 src-tauri）
  - `cargo test --all-features --lib commands::ai` 以及本任务列的模块
  - 评测桥三步（README「讨论类场景读 App 真代码」），`--rust-prompts` 下 24/24；`npm run eval:ai` 24/24
  - `npm run lint`、`npm run check:docs`
- 合入后：手动触发 ai-eval-live.yml（workflow_dispatch），门槛过，结果贴 PR。
- 云端跑 cargo 前：`sudo apt-get install -y libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev`。

# P2b 翻译 / X-Ray 迁入 + 防剧透截止口径统一（与 P2a、P4a、P4b 并行）

体检问题：#9（X-Ray 不用别名/混合检索、96k 预算）、#13 的翻译部分（书原文进 system）、1d 遗留（X-Ray 和「本章人物」截止仍锚视口开头 / TXT 取 start）。
出处：audit-out/入口清单.md 第 6、7 节；记忆 ai-context-audit-2026-12-08「遗留小项」。

先读：
- src-tauri/src/commands/translation.rs（全文）
- src-tauri/src/commands/ai/xray.rs（137–404 组装；21 行检索预算）
- src-tauri/src/ai/grounding/spoiler.rs：resolve_chat_cutoff_inner 的 use_text_end、cutoff_for_position vs cutoff_for_chat_position、谁还在调旧口径（grep resolve_cutoff / cutoff_for_position）
- src-tauri/src/commands/ai/person_aliases.rs：list_people_so_far
- src-tauri/src/commands/ai/context/chat.rs：检索段（别名 resolve_with_cutoff → retrieval_queries → hybrid/BM25），这是要复用的做法

只准改：translation.rs、xray.rs、person_aliases.rs、spoiler.rs、新 context/retrieval.rs（把 chat.rs 检索段抽成共用函数，chat 改调它且提示词逐字不变）、context/eval.rs、scripts/ai-eval/*、测试。

要做：
1. 抽 `context/retrieval.rs`：`retrieve_for_question(db, env, book_id, question, budget, cutoff) -> (excerpts, alias_resolution)`，讨论和 X-Ray 共用。
2. X-Ray 改用它（别名 + 混合检索），预算从 96k 降到与讨论同一常量 RETRIEVAL_BUDGET_TOKENS；sources 过滤沿用现状。
3. 翻译：`context` 从 system 挪到 user 的结构化块（`[Surrounding text]…[/Surrounding text]`）；英文书翻人名时带上人物译名表（别名表里有中文译名的条目，最多 20 条，受截止约束）。
4. 截止口径统一：X-Ray 与「本章人物」改用与讨论相同的 `resolve_chat_cutoff_with_cfi`（视口末尾 / TXT 取 end）。**这会改已有测试的期望**——属需求变更（1d 定的口径），可以改，但只改这几条断言，并在 RESULT.md/PR 里逐条列出，Claude 读 diff。
5. 评测：S07（translation）、S11、S15（xray）改走 Rust；S15 加断言：截止后的人物不出现。

完成标准：讨论提示词逐字不变；翻译/X-Ray 差异只在上面几条；验收全过。

注意：agy-tasks/ 目录不准改、开 PR 前由 Claude 删掉。
