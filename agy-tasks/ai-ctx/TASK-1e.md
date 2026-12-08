# 任务 1e：翻页/换对话后前端不再带着旧选区和旧引用

背景（问题 #6 前端、#1 残余）：
- 手机端在第 1 章点过一个词，翻到第 3 章再打开 AI，输入框还带着第 1 章的旧词；
- 侧栏挂了一个引用后切到另一条历史对话，旧引用跟着过去被误发；
- 查词卡点「讨论」时把整个查词结果 `JSON.stringify(result)` 塞进对话，AI 看到一坨 JSON。

先读：
- src/pages/Reader.tsx 690–740 行（`stashedSelectionRef`）以及 relocate/翻页/换章的处理（grep `relocate`、`onRelocate`、`sectionIndex`）
- src/components/AiPanel.tsx 115–125 行（pendingQuotes）、375–380 行 `handleSelectChat`
- src/components/learning-card/LearningCardController.tsx 590–620 行（`JSON.stringify(result)` 所在的「讨论/ask_ai」动作）及 result 的类型定义
- tests/ai-selection-context.test.ts（PR #410 加的，看它怎么测这些组件，照着写）

只准改：src/pages/Reader.tsx、src/components/AiPanel.tsx、src/components/learning-card/LearningCardController.tsx，新建的小工具函数文件（如需要），以及新测试。

要做：
1. 翻页（位置变化）或换章时清空 Reader.tsx 的 `stashedSelectionRef`。
2. AiPanel `handleSelectChat` 切换对话时清空 `pendingQuotes`。
3. 查词卡「讨论」不再塞 JSON：把 result 转成清洗后的纯文本摘要（词、读音、简明释义、例句各一行；去掉空字段和内部字段），并把查的词作为 focusWord 传过去（看 #410 加的 focusWord / sentenceContext 怎么传，沿用）。摘要生成写成一个纯函数，方便单测。

完成标准（先写失败的测试）：
- 纯函数测试：典型查词 result → 摘要里有词和释义、不含 `{`、`"`、字段名；空字段不出现
- AiPanel：有 pendingQuotes 时切换对话 → 清空
- Reader：存了 stashed selection 后触发位置变化 → 再取为空（能单测就单测；不好测就把清理逻辑抽成小函数测它）
- 已有测试（含 tests/ai-selection-context.test.ts）全过

验收命令：
- `npx vitest run tests/ai-selection-context.test.ts tests/<你的新测试文件>`
- `npx tsc --noEmit -p .`（或 `npm run typecheck`）
- `npm run lint`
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
