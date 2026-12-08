# 任务 1d：防剧透的 4 个漏洞（后端）

背景（问题 #5）：开着防剧透时，(1) 人物消歧提示里冒出后面章节才出场的人物和全书出现次数；(2) 书没索引/PDF 时路由指令叫模型「draw on your own knowledge」，直接剧透结局；(3) 视口截断锚在屏幕顶端，屏幕下半已看到的内容被当成没读；精确匹配因空白/注音失败时静默放行整章（连本章摘要）；(4) ai_chat 用数据库里滞后的 current_cfi。

本副本已包含 1a（路由按问题判断）和 1b（中文译名）的改动，在它们之上做。

先读：
- src-tauri/src/ai/grounding/spoiler.rs（全文，重点 14–108、240–279 行：parse_text_offset、locate_section_chunk_index、退回 Section(s) 的地方）
- src-tauri/src/commands/ai/chat.rs：133–137（防剧透禁令）、420–450（*_Unavailable 路由指令）、调 aliases::resolve / resolve_descriptions 的地方（grep）、spoiler_cutoff 的来源（grep spoiler_cutoff、current_cfi）
- src-tauri/src/ai/grounding/aliases.rs：resolve、resolve_descriptions、people_met（约 190 行）
- src-tauri/src/ai/grounding/summarize.rs：约 817 行 load_section_overview 的章节范围
- src/hooks/useAiChat.ts：调 ai_chat 的参数（只为加 current_cfi）
- 前端 matchQuote.ts（grep 文件名）：归一化模糊匹配的现成做法，Rust 里照着写

只准改：spoiler.rs、chat.rs、aliases.rs、summarize.rs、src/hooks/useAiChat.ts（只加一个参数），以及新测试。

要做：
1. 防剧透开着时，所有 *_Unavailable 路由的指令里不再有「draw on your own knowledge」类句子；改为「只根据已读内容回答，未读部分不要推测或透露」。防剧透关着时保持现状。
2. aliases::resolve / resolve_descriptions 接 spoiler_cutoff（Option）：有截止时，首次出现在截止之后的人物不显示；出现次数只数截止之前的。没截止时行为不变。
3. spoiler.rs：视口定位锚到匹配**末尾**（match_start + needle 长度），TXT 的 textloc:v2:start:end 取 end；精确匹配失败时先做归一化（去空白、全半角、注音/ruby 文字）模糊匹配；仍失败才退回 Section(s)，且这种退回时 load_section_overview 不含当前章（< s，不是 <= s）。
4. ai_chat 命令新增可选参数 current_cfi（前端把阅读器实时位置传进来），有它时优先用它算截止，没有才读数据库。

完成标准（先写失败的测试）：
- 防剧透开 + 无索引问全书 → 指令里没有 "own knowledge"；防剧透关 → 照旧
- 别名：截止在第 2 章，第 5 章才出场的人物不出现在 resolve 结果；第 1、3 章各提到 2 次的人物，截止在第 2 章时计数为 2
- 视口匹配成功时，截止位置在视口文字末尾所在 chunk（屏幕下半的句子算已读）
- 视口文字和正文只差空白/全半角时仍能定位，不退回整章
- 退回 Section(s) 时概览不含当前章摘要
- ai_chat 传了 current_cfi 时用它（把选择逻辑抽成纯函数测）
- 已有测试全过

验收命令：
- `cargo test --manifest-path src-tauri/Cargo.toml --lib ai::grounding::spoiler`
- `cargo test --manifest-path src-tauri/Cargo.toml --lib ai::grounding::aliases`
- `cargo test --manifest-path src-tauri/Cargo.toml --lib ai::grounding::summarize`
- `cargo test --manifest-path src-tauri/Cargo.toml --lib commands::ai::chat`
- `cargo clippy --manifest-path src-tauri/Cargo.toml --lib -- -D warnings`
- `npx tsc --noEmit -p .`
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
