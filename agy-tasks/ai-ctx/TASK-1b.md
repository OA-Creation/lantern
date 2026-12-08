# 任务 1b：人物别名不再删掉中文译名

背景（问题 #3）：读英文原著时用中文问「达西为什么生气」，人物别名表本应有「达西 → Mr. Darcy」。aliases.rs 的提示词让模型生成跨语译名，但 `evaluate_attempt` 用 `alias_occurs_in_book` 要求每个别名都在原书正文字面出现，英文书里没有汉字，所以中文译名全被删光。

先读：
- src-tauri/src/ai/grounding/aliases.rs：约 521–540 行（提示词里的跨语别名）、733 行 `alias_occurs_in_book`、1035 行起 `evaluate_attempt`（1060–1080 行那段 `continue`）、约 1889 行拼音兜底匹配
- 同文件测试模块里 `evaluate_attempt_commits_survivors_and_silently_drops_the_rest`（约 2475 行）和它用的测试辅助函数

只准改：src-tauri/src/ai/grounding/aliases.rs（含其测试模块）。

要做：
1. 在 `evaluate_attempt` 里，`alias_occurs_in_book` 只用于**与原书同文字（script）**的别名（防模型编造英文简称）。跨文字的别名（例：英文书里的中日韩文字别名；中文书里的拉丁字母别名）放行，不查字面出现。
2. 放行跨文字别名的前提：它对应的 canonical 名字必须真的在书里出现（沿用现有 canonical 校验；没有就补上）。
3. 判断「文字」用简单可靠的办法：别名里有 CJK 统一表意文字/假名/谚文 → CJK；否则视为拉丁等。书的主文字用书的语言字段或正文抽样判断，二选一，RESULT.md 写清。
4. 确认拼音兜底匹配（约 1889 行）在中文译名保留后能用上；只看、不改逻辑，有问题写进 RESULT.md。

完成标准（先写失败的测试）：
- 英文书、canonical「Mr. Darcy」在正文中、模型返回别名「达西」「Darcy」 → 两个都保留
- 英文书、模型返回英文别名「Fitzwilliam D.」不在正文 → 被丢弃（现有行为不变）
- 英文书、canonical 不在正文、别名「达西」→ 被丢弃
- 中文书、别名「Lin Zhou」（跨文字）、canonical「林舟」在正文 → 保留
- 已有测试全过

验收命令：
- `cargo test --manifest-path src-tauri/Cargo.toml --lib ai::grounding::aliases`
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
