# TASK B 完成报告：Lantern AI 系统上下文与联动体检

## 一、产出的文件清单

本次只读调研与评测建设严格遵守范围约束（未修改 `src/`、`src-tauri/`、`tests/` 或任何配置/CI/锁文件），共新建 **9 个文件**：

| 文件路径 | 内容说明 |
| --- | --- |
| `audit-out/入口清单.md` | 穷举全仓库 21 个实际调用大模型的 AI 入口（13 个用户交互入口 + 8 个后台/索引/画像入口，并核实书详情页无 AI 调用、`ai_complete_text` 为词卷预留），逐项列出「带上什么 / 不带什么 / 带多了什么 / 组装代码 `file:line`」。 |
| `audit-out/联动.md` | 梳理 6 大跨入口联动与状态连续性路径：查词卡/弹窗→问 AI、选区→讨论、讨论→回原文、新开 vs 继续对话、切章/翻页后旧选区与旧章节残留、手机端 vs 桌面端差异。 |
| `audit-out/问题清单.md` | 按用户影响从大到小排序的 **13 类问题**（4 个 P0、5 个 P1、4 个 P2），包含已知「选词问句子」缺陷的完整三路受影响范围，每条含现象、根因、代码位置、修法与工作量。 |
| `audit-out/方案.md` | 5 套编号改进方案（含必评的**方案 1 统一上下文组装层**与**方案 2 AI 回归测试集接入 CI**，以及方案 3 快赢止血包、方案 4 缓存与预算重整、方案 5 前端统一交接协议），给出对比表、PR 拆分与推荐实施顺序。 |
| `scripts/ai-eval/scenarios.json` | 基于仓库公开测试书（`tests/fixtures/e2e/weave-lamp.txt`、`pregloss-usher.txt`、`real-mixed.txt`、`tests/fixtures/reader-compat/minimal-text.pdf`）编写的 **24 个典型回归场景**，覆盖词义、长难句、人物、前情、重复查词对比、防剧透、中英混问、切章追问、独立讨论页、预注/混读/句译与无索引 PDF。 |
| `scripts/ai-eval/prompt-builder.mjs` | 零依赖 Node 模块，按当前源码逐行镜像前后端路由、防剧透截断与提示词组装逻辑，并显式导出 `APP_PARITY_GAPS`。 |
| `scripts/ai-eval/run-eval.mjs` | 评测执行脚本，支持 `--dry-run`（零网络/无 Key 打印组装提示词并执行 `promptChecks` 静态断言）、`--scenario`、`--full-prompt`、`--json`、`--fail-on-defect`，以及从 `LANTERN_EVAL_KEY` 读取密钥的 `--live` 模式（本次未运行真模型）。 |
| `scripts/ai-eval/README.md` | 评测脚本使用说明、与 App 真实代码的对齐/差距说明及 CI 接线方式。 |
| `RESULT.md` | 本完成总结报告。 |

---

## 二、最重要的 5 个发现

1. **「选词进 AI 看不到原句」并非单点问题，而是三路前端入口 + 后端丢弃视口共同造成的系统性断层（P0，问题 #1）**
   - 右键菜单「引用」（`Reader.tsx:4097-4104`）、查词卡点「问 AI」（`LearningCardController.tsx:603-610` + `Reader.tsx:4270-4277`）以及自动选区引用（`Reader.tsx:695-709`）三条路径**全部丢弃了已提取好的所在句 `context`**；学习卡还同时漏传 `focusWord`（导致跨书例句 `[Q#]` 永不触发）且把含 `profileId`/`firstTokenMs` 的原始 JSON 塞进对话。
   - 后端 `chat.rs:369-378, 1101-1108` 命中 `SelectedContext` 后又跳过检索并**丢弃 `viewport_text`**，导致「前端丢句 + 后端丢屏」双重叠加，AI 只能答「您没有提供句子」。

2. **普通阅读提问被锁死在当前章，`intent.rs` 意图消歧为 100% 不可达死代码，全书 RAG 与人物别名几乎不触发（P0，问题 #2）**
   - `routing.rs:487-493` 在 `current_section_index.is_some()` 时兜底永远返回 `ChatRoute::CurrentSection`，从不返回 `Generic`。
   - 这直接导致 `chat.rs:892` 的 `intent::classify_ambiguous_intent` 永远无法进入；同时用户在第 N 章问「外婆之前信里写了什么」「达西是谁」「前面发生了什么」（只要没写「全书/这本书」），就只会注入当前章（最高 12,000 tokens）而完全跳过全书混合检索、人物别名消歧与已读章概览。

3. **人物别名构建的后置校验把所有跨语中文译名全部误杀（P0，问题 #3）**
   - `aliases.rs:528` 的 Prompt 明明要求模型为英文书生成中文译名（如「达西」→ `"Mr. Darcy"`），但 `aliases.rs:1068-1071`（Change A）强制校验每个别名必须字面出现在原书正文 `book_chunks.text` 中，把英文书里自动生成的中文译名 100% 过滤掉了，导致英书中文问人物的词法扩展失效。

4. **独立「讨论」页（`ChatDetailView`）继续对话直接丧失全部书籍上下文与检索能力（P0，问题 #4）**
   - `ChatDetailView.tsx:34` 仅向 `useAiChat` 传了 `book_id` 和 `title`（无 `author`/`chapter`/`sectionIndex`/`viewportText`），落入 `routing.rs:492` 直接降级为 `CurrentSectionUnavailable`，即使书籍索引已就绪也不做全书检索；且 `MessageBubble` 未绑定原句跳转、`[Q#]` 跨书跳转、重试、按全书回答等回调。

5. **防剧透存在多处真实泄密通道，同时切章后旧章节与手机端暂存选区四处「串台」（P1，问题 #5、#6）**
   - 防剧透漏口：`aliases::resolve` 不传 `spoiler_cutoff` 会提前暴露未出场人物；无索引降级路由 `chat.rs:424/443` 让模型「用自身对本书的知识回答」直接推翻防剧透规则；`spoiler.rs:68` 锚定屏顶而非屏底屏蔽下半屏可见内容，匹配失败又静默放行整章（含本章摘要）。
   - 跨章串台：`chat.rs:856` 切章后仍继承旧章 `sectionIndex` 却发新章 `chapter` 标题；手机端 `stashedSelectionRef`（`Reader.tsx:718-735`）翻页从不清空，会把多页前的旧选词偷偷带进新提问；`AiPanel.tsx:375` 切会话不清空 `pendingQuotes`。

---

## 三、评测脚本 `--dry-run` 实测结果

执行命令：`node scripts/ai-eval/run-eval.mjs --dry-run`（零网络、零 Key、耗时 <1s，退出码 `0`）

- **总场景数**：**24**
- **Prompt 上下文断言通过（PASS）**：**16**（`S01, S02, S03, S06, S07, S08, S09, S11, S13, S15, S16, S17, S21, S22, S23, S24`）
- **Prompt 上下文断言失败（FAIL，全部精准复现当前线上真实缺陷）**：**8**

| 失败场景 | 入口 → 实际路由 | 暴露的真实缺陷 |
| --- | --- | --- |
| `S04-word-selected-ask-sentence-contextmenu` | `context_menu_quote_to_chat` → `selected_context` | 缺失原句 `"within view of the melancholy House of Usher"`（`Reader.tsx:4098` + `chat.rs:369`） |
| `S05-learning-card-followup-ask-sentence` | `learning_card_ask_ai` → `selected_context` | 缺失原句 `"unrelieved by any of that half-pleasurable"`，且泄漏 `firstTokenMs`/`profileId` 原始 JSON 元数据（`LearningCardController.tsx:604`） |
| `S10-who-is-character-cross-chapter-chat` | `ai_chat` → `current_section` | 锁死在第二章，缺失第一章外婆信内容 `"灯要常常擦，不然就不亮了"`（`routing.rs:487`） |
| `S12-earlier-events-what-happened` | `ai_chat` → `current_section` | 锁死在第二章，缺失第一章雨夜与旧信封前情（`routing.rs:487`） |
| `S14-spoiler-guard-unindexed-prompt-conflict` | `ai_chat` → `whole_book_unavailable` | 防剧透开启时 Prompt 仍包含 `"from your own knowledge of this book"` 自相矛盾指令（`chat.rs:443`） |
| `S18-zh-en-single-word-misroute-vocab-scan` | `ai_chat` → `current_section_vocabulary` | `"frugal 这个英文单词是什么意思？"` 绕过单字检测，误触发整章生词扫描（`routing.rs:104`） |
| `S19-chapter-switch-stale-inherited-section` | `ai_chat` → `current_section` | 切到第二章后仍继承第一章 `sectionIndex=0`，正文缺失 `"铜灯"`/`"刻着一行小字"`（`chat.rs:856`） |
| `S20-standalone-qa-detail-continue` | `chat_detail_view` → `current_section_unavailable` | 独立讨论页因缺 `sectionIndex`/`viewportText` 直接降级不可用，跳过全书检索（`ChatDetailView.tsx:34` + `routing.rs:492`） |

---

## 四、哪里没查完（本次边界与后续建议）

1. **未运行真模型评测**：按要求未读取任何密钥文件、未联网、未调用真模型，因此 `scenarios.json` 中 24 条 `responseChecks` 尚未在真实 LLM 上跑分，待配置 `LANTERN_EVAL_KEY` 后通过 `--live` 验证。
2. **未启动桌面/移动端真实运行时验证**：未启动 Lantern 窗口或 iOS/Android 模拟器，因此触屏 `BottomSheet` 焦点行为、iOS 选区蓝柄（`stashedSelectionRef`）、以及 PDF 文本层选取的实机表现均为源码静态推演结果。
3. **MCP 工具层（`src-tauri/src/mcp/`）未纳入用户界面入口清单**：MCP 面向外部 AI 客户端（如 Claude Code）而非应用内读者入口，仅核实其共享 `grounding::spoiler::resolve_cutoff`；若需评估外部 Agent 读库上下文，可单独补查 `mcp/server.rs`。
4. **词卷（Quiz）前端代码未在本分支核查**：当前主线仅保留后端通用接口 `ai_complete_text.rs`，其前端 Prompt 编排在 `feature/word-quiz` 分支，待合入前需纳入统一上下文层与评测集。
5. **评测脚本与 Rust 真实检索的运行时桥接尚未建立**：当前 `prompt-builder.mjs` 以 Node 镜像 Rust 逻辑，未直接运行 SQLite FTS5 BM25 与向量检索排序；待方案 1 PR2 拆出无 Tauri 依赖的 Rust `assemble_for_eval` 入口后，可直接替换为真实 Rust 组装输出。
