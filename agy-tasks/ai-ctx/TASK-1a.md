# 任务 1a：AI 问题范围按问题判断 + 单词误判成列词 + 切章不串台（后端）

背景：读者在阅读器里问「达西是谁」「前面发生了什么」时，AI 被锁死在当前章（问题 #2）；问「frugal 这个英文单词什么意思」被误判成整章列生词（#7）；换章后还继承上一章的章节和选区（#6 后端）。maple 已定：**问题范围按问题自动判断**。

先读：
- src-tauri/src/commands/ai/routing.rs：`classify_chat_route`（约 368 行起，兜底在 480–495 行附近）、`is_single_word_lookup`（约 90 行）、`is_vocabulary_request`、`has_whole_book_intent`、`is_current_section_request`
- src-tauri/src/commands/ai/chat.rs：830–912 行（inherited_section_index、effective_section_index、调 `intent::classify_ambiguous_intent` 的条件）、1000–1075（CurrentSection 分支）、1100–1360（Generic 的全书混合检索、aliases::resolve、load_section_overview）、1400–1411（[Carried passage]）
- src-tauri/src/commands/ai/intent.rs（全文，136 行）

只准改：routing.rs、chat.rs、intent.rs（及其中的测试模块）。

要做：
1. `classify_chat_route` 兜底：没写范围词的开放问题——人物（「X 是谁」「谁」）、前情回溯（「之前/前面/上次/以前/后来怎么了」）——返回 `ChatRoute::Generic`，这样 chat.rs 里 `classify_ambiguous_intent` 才能真正跑到。问眼前内容（「这里/这段/这句/这页/本章」）仍走 CurrentSection。其余拿不准的保持现状（交给 Generic 里的意图判断也可以，RESULT.md 写清选择）。
2. 当前没有章节（`current_section_index == None` 且没有视口文字）时，不再返回 `CurrentSectionUnavailable`，改走 `Generic`（讨论页继续聊就是这种情况；Generic 本身会在书没有索引时降级，确认一下降级时不报错）。只有用户明说「本章/这一章」而确实拿不到章节时才保留 CurrentSectionUnavailable。
3. Generic 路由要同时带：全书混合检索 + 已读章概览 + 人物别名，并受防剧透截止限制（沿用现有截止逻辑，不改 spoiler.rs）；另外**带上当前视口文字**（有的话），让模型知道读者眼前在哪页。
4. `is_single_word_lookup`：「<词> 这个英文单词什么意思」「<词> 这个词怎么理解」「<词> 和 <词> 有什么区别/对比」都算单词询问，不判 CurrentSectionVocabulary。只有「列出/找出/挑出/有哪些/生词表/难词表」这类列表动词才算列词请求。
5. 「翻译本段全文」「翻译这段全文」不因「全文」走 WholeBook（「全文」后接在「本段/这段/这页」之后时不算全书）。
6. chat.rs：读者已换章（本轮 current_section_index ≠ 上一轮记录的章节）时，不继承上一轮的 sectionIndex，也不继承 SelectedContext / [Carried passage]；除非用户明说「刚才那句/刚才那个词/上面那段」之类。

完成标准（每条一个单元测试，先写、先看它失败）：
- 「达西是谁？」「前面发生了什么？」有当前章时 → Generic
- 「这一段讲了什么」→ CurrentSection
- 无当前章、无视口、问「外婆和林舟有哪些感人细节」→ Generic（不是 CurrentSectionUnavailable）
- 「frugal 这个英文单词是什么意思？和 economical 有什么区别？」→ 不是 CurrentSectionVocabulary
- 「列出本章生词」→ CurrentSectionVocabulary
- 「翻译本段全文」→ 不是 WholeBook
- 上一轮第 1 章 SelectedContext，本轮第 5 章问「这里讲了什么」→ 不继承第 1 章（用能单测的纯函数验证；需要的话把判断抽成小函数）
- 上一轮第 1 章，本轮第 5 章问「刚才那句什么意思」→ 仍继承

验收命令：
- `cargo test --manifest-path src-tauri/Cargo.toml --lib commands::ai::routing`
- `cargo test --manifest-path src-tauri/Cargo.toml --lib commands::ai::chat`
- `cargo test --manifest-path src-tauri/Cargo.toml --lib commands::ai::intent`
- `cargo clippy --manifest-path src-tauri/Cargo.toml --lib -- -D warnings`（若太慢可只跑 cargo check）
## 通用规矩（每份任务单都适用）
- 先读：仓库根 AGENTS.md；本任务「先读」列出的文件。不要通读整个仓库。
- **限时**：本轮 ≤30 分钟。开工 10 分钟内先在仓库根写 RESULT.md 的「部分结果」段（读到了什么、打算改哪几个函数），之后边做边补。
- **先写失败的测试，再改代码**。新测试放进被改文件已有的 `#[cfg(test)] mod tests` 或已有的同名测试文件里（先 `ls tests` / `grep -rn` 查已有测试）；文件名照仓库短横线习惯。
- **不准改或删已有测试，不准加 skip/ignore。** 已有测试和需求冲突就停手，把冲突写进 RESULT.md。
- 只准改本任务「只准改」列出的文件（外加新测试）。不提交、不推送、不装依赖、不改 CI/锁文件/配置。
- 只用白名单命令，一次一条，不用 && 或管道，不读 .git。
- 只跑相关测试（下面给了命令），不跑全量构建/E2E。
- 所有给用户看的字符串走 i18n（src/i18n/en.json、zh.json，新键插到字母序位置）。
- 做完把 RESULT.md 写完整：改了哪些函数/为什么、新加了哪些测试、跑了哪些命令和结果、疑点（可疑的已有行为只写在这里，不写成断言）。
