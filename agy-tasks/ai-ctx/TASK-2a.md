# 任务 2a：AI 回归评测脚本可在检查里跑（只做脚本，CI 由 Claude 接）

背景：体检时写了 scripts/ai-eval/（24 个场景，dry-run 打印组装提示词并做静态断言）。要让它进检查：dry-run 失败要能让命令非零退出，已知待修的缺陷先标出来不挡检查。

准备：协调者已把 claude/ai-ctx-audit-report 分支里的 scripts/ai-eval/ 四个文件（README.md、prompt-builder.mjs、run-eval.mjs、scenarios.json）放进本副本，它们是未跟踪的新文件，属于本任务的改动。不要 audit-out/。

先读：scripts/ai-eval/README.md、run-eval.mjs（全文）、scenarios.json 的结构（不必读完每个场景）。

只准改：scripts/ai-eval/ 下的文件，package.json 的 scripts 段（只加一行 `"eval:ai": "node scripts/ai-eval/run-eval.mjs --dry-run --fail-on-defect"`），以及新测试。

要做：
1. 删掉真模型请求里的 `temperature`（约 171 行；Claude 接口对部分模型发 temperature 会 400）。
2. `--fail-on-defect`：dry-run 下任何场景的断言失败 → 退出码 1；但场景标了 `"expectedDefect": true`（已知待修）时，它的失败只打印「已知缺陷」不计入失败；反过来，标了 expectedDefect 却全部通过 → 打印「已修好，请删掉 expectedDefect 标记」并退出码 1（逼着修好后删标记）。
3. 在 scenarios.json 里给现在 dry-run 失败的那几个场景加 `"expectedDefect": true`，并加 `"defectRef": "#2"` 这类字段写对应问题编号（问题编号见场景说明；对不上就写 RESULT.md）。
4. 跑 `node scripts/ai-eval/run-eval.mjs --dry-run --fail-on-defect` → 退出码 0。
5. README 补一段：expectedDefect 的含义和修好后要删标记。

完成标准：
- 上面命令退出码 0；故意把一个通过的场景标成 expectedDefect 会退出码 1（手试后改回，结果写 RESULT.md）
- 不需要联网、不需要 key
- 加一个小的 vitest 或 node 测试覆盖退出码逻辑（可选，若测试框架方便）

验收命令：
- `node scripts/ai-eval/run-eval.mjs --dry-run --fail-on-defect`
- `node scripts/ai-eval/run-eval.mjs --dry-run --json`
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
