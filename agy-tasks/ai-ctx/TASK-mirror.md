# 任务 mirror：评测镜像跟上已合入的修复，删掉修好场景的 expectedDefect

背景：scripts/ai-eval/prompt-builder.mjs 用 JS 逐段镜像 Rust 路由/提示词组装和前端引用打包（不调真代码）。最近合入的修复：#410（选词问句子带上句子）、#412（换章清暂存选区、查词卡讨论改纯文本摘要 + focusWord）、#413（讨论页传书名作者、不传旧章节）、#416（routing.rs/chat.rs/intent.rs：开放问题走 Generic、无章无视口走 Generic、单词不误判成列词、「本段全文」不算全书、换章不继承）。镜像还是旧逻辑，所以 S04、S05、S10、S12、S18、S19、S20 仍标着 expectedDefect。S14（防剧透，#5）还没修，不动。

先读：scripts/ai-eval/README.md、prompt-builder.mjs（全文）、scenarios.json 里上面 7 个场景；然后对照 main 上的真代码：src-tauri/src/commands/ai/routing.rs（classify_chat_route、is_open_book_question、is_single_word_lookup、is_vocabulary_request、has_whole_book_intent）、chat.rs（resolve_turn_inheritance、has_section_changed、[Visible reading area]）、src/components/ChatDetailView.tsx、learning-card/ai-summary.ts、src/hooks/useAiChat.ts 的 messageContentForApi。

只准改：scripts/ai-eval/prompt-builder.mjs、scripts/ai-eval/scenarios.json（只删 expectedDefect/defectRef 两个字段，不改场景断言）。

要做：
1. 让镜像逐段对齐上面真代码的现行逻辑（文件头注释里的 file:line 也更新）。
2. 跑 `node scripts/ai-eval/run-eval.mjs --dry-run --fail-on-defect`：报「已修好请删标记」的场景，删掉它的 expectedDefect 和 defectRef。
3. 镜像对齐后仍失败的场景：不准改断言；在 RESULT.md 写清是真代码还有缺陷（写出哪句断言、真代码哪里）还是镜像没对齐。

完成标准：上面命令退出码 0；S14 仍标 expectedDefect；RESULT.md 列出每个场景的结论。

验收命令：
- `node scripts/ai-eval/run-eval.mjs --dry-run --fail-on-defect`
- `node --experimental-strip-types --test tests/ai-eval.test.ts`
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
