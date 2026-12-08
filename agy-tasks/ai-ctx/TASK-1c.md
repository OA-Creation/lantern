# 任务 1c：「讨论」页继续聊时带上书的上下文（只做前端）

背景（问题 #4）：在首页「讨论」里点开一条旧对话继续问，AI 说「未能加载本书正文」；消息里的引用跳转、重试、按全书回答按钮都没有。后端「没有当前章节时走全书检索」由另一个任务（1a）做，**本任务只改前端**。

先读：
- src/components/ChatDetailView.tsx（全文；31–35 行 `useAiChat(chat.book_id, { title })`，196–213 行渲染 MessageBubble）
- src/components/MessageBubble.tsx 的 props（onRetry、onRetryWithWholeBook、onReanswerWithOverview、onNavigateToCfi、onNavigateToQuote、onQuoteReply）
- src/components/AiPanel.tsx 里这些回调是怎么实现并传给 MessageBubble 的（照抄做法，能抽公共函数就抽到一个新的小模块里共用，别复制两份）
- src/hooks/useAiChat.ts 的入参（author、chapter、sectionIndex、viewportText、防剧透开关等）
- 跳转到书里某位置现在怎么做（全仓 grep `navigate(` 和 `/reader/` 找打开阅读器到指定 cfi 的现成写法）

只准改：src/components/ChatDetailView.tsx、src/components/MessageBubble.tsx（仅当需要）、新建的共用小模块、src/i18n/en.json 和 zh.json（仅当需要新文案），以及新测试。

要做：
1. ChatDetailView 调 useAiChat 时传完整书信息：书名、作者（从书库取 author，现有 hook 或命令里找）、上次对话的章节/sectionIndex（对话记录里有就用，没有就不传）、防剧透开关（按全局设置）。
2. MessageBubble 接上：onRetry、onRetryWithWholeBook、onReanswerWithOverview、onQuoteReply（引用回复到输入框）、onNavigateToCfi / onNavigateToQuote（打开阅读器跳到该位置；跨书例句跳到对应的书）。
3. 不改后端。

完成标准：
- 新加 vitest 测试：渲染 ChatDetailView（mock useAiChat / 路由），断言传给 useAiChat 的参数含 author；MessageBubble 收到上述回调；点「重试」调到 hook 的重试函数；点引用会导航到带 cfi 的阅读器地址。
- 类型检查、lint 通过。

验收命令：
- `npx vitest run tests/<你的新测试文件>`（先 `ls tests | grep -i chat` 看已有的）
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
