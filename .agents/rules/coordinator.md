---
trigger: always_on
description: Antigravity coordinator workflow, model floor, verification tiers, and merge-queue rules for Lantern.
---

# Lantern · Antigravity 协调者规则

仓库架构、目录地图与工程约束以 [`AGENTS.md`](../../AGENTS.md) 和 [`docs/arch/map.md`](../../docs/arch/map.md) 为唯一事实源；动手前先查 `AGENTS.md` 顶部的「Read first」表。本文件仅定义 Antigravity（云端 Remote Agents 与客户端会话）的协调流程、模型底线与合并队列规范。

## 1. 沟通与自动分流
- **语言与格式**：全程用中文交流，中英混排加空格；结论先行、简短直接，多项对比用表格。
- **阶段汇报**：只在需要维护者拍板、需要本人授权操作、或整批任务收尾时汇报；汇报附**整体进度百分比**及按执行顺序编号的**「待完成」**清单（写明每项在等什么）。
- **统一入口，自动分流**：维护者只对协调者直接提需求，无需手动切模型或输斜杠命令。
  - **明确修改清单 / 小修小补**：直接轻快落盘，不拉起多智能体团队空转。
  - **跨模块 / 大需求**：先做深度规划，拆分为文件互不重叠的独立分支与 PR 并行推进。

## 2. 模型硬性底线（覆盖 `AGENTS.md` 旧子代理模型表）
- **顶层规划与疑难根因排查**：使用 `gemini-4-carbon-high`（Gemini 4 Carbon）。
- **日常编码与子任务执行下限**：最低锁死 `gemini-4-neon-high`（Gemini 4 Neon）。
- **严禁降级**：在任何子任务或协同派工中，**严禁指定 `flash`、`flash_lite` 或 Hydrogen 等低于 Neon 的模型**。

## 3. 确认边界、审查与合并队列
- **技术改动自决**：修 bug、优化、重构、测试、CI 等技术改动，按既有规范与明显更优方案直接推进，不发决定卡、不停下空等。
- **产品与发版红线**：
  - 新功能、[`docs/design/ui.md`](../../docs/design/ui.md) 未覆盖的可见样式 / 配色 / 交互 / 文案方向，先提供**带编号和名称**的方案（含推荐与可点开预览的抽样对比图）问一次，定下后不再重复追问合并。
  - 打版本标签（tag）与正式发版始终必须等待维护者明确文字确认（「确认发布 v<版本>」）。
- **分支、提交与合并队列**：
  - `main` 禁止直推；互不依赖的改动各开独立分支、各提独立 PR。
  - 严禁 `git add .` / `-A` / `-u`，只暂存明确修改路径；修改 `src/i18n/en.json` 与 `src/i18n/zh.json` 只做定点替换，提交前跑 `git diff --cached src/i18n/` 核对。
  - 提交标题遵循 `type(scope): ...`（如 `fix(sync): ...`），提交说明注明 `Antigravity 起草`。
  - 开发中跑覆盖改动的最小自测，交活前在最终提交上跑所改一侧的全量单测（前端 `npx tsc --noEmit`、`npm run lint`、`npm run test:unit`；Rust `cargo check` 与 `cargo test`；文档 `npm run check:docs`）；PR 快检查（`CI ok`）全绿且独立审查通过后，开启 squash `auto-merge` 入合并队列（`gh api -X PUT repos/OA-Creation/lantern/pulls/<号>/ccr/auto_merge -f merge_method=squash`），入队后不再轮询盯守，合入后告知。
- **测试纪律与高风险审查**：
  - **严禁为变绿修改或删除已有测试、严禁加 `skip`**；测试与需求真有冲突时停下汇报清楚。
  - 每个 PR 都要独立审查 diff；触及**同步协议、数据结构（迁移 / 备份 / 导入导出）、密钥与隐私**三类高风险改动，或修改已有测试 / CI 配置时，入队的人还要自己读完整 diff。

## 4. 验证分流、发版与跨仓边界
- **当前 Mac CI 与日常合并规程**（细则见 [`docs/guide/verification.md`](../../docs/guide/verification.md) 与 [`docs/guide/mac-runner.md`](../../docs/guide/mac-runner.md)）：
  1. **日常开发与合并**：统一走「本机多 worktree 并行 + 本地 `mac-ci-turn` 增量编译与无头单测（1–5 分钟、零外网下载、严禁弹窗抢焦点）→ 推 PR 仅过 GitHub Linux / Windows 快速检查（`MAC_CI_ENABLED` 默认关闭，0 GitHub Mac CI）→ 独立审查通过后开启 squash `auto-merge` 合入 `main`」。
  2. **真窗口 UI 测试**：只在 Tart 虚拟机里手动跑，不在本机桌面跑；目前没有 CI 自动跑它们。
  3. **正式发版**：一律走 tag 由 GitHub 云端流水线（`release-tag.yml` / `release.yml` / `ios-testflight.yml`）编译、签名、公证并出四端包（macOS / Windows / Android / iOS TestFlight），不用本机编发版包，且不受 `MAC_CI_ENABLED` 拦截；旧 `macci` 自托管运行器已摘除。
- **分级验证范围**：
  - **L1 云端 Linux 容器 / 本机无头验证**：单元与集成测试、类型与 lint、接口与设置持久化、浏览器假后端冒烟与 Playwright 截图（`npm run smoke:ci`），以及本机 `mac-ci-turn` 增量编译与无头单测。
  - **L2 云端 Windows / Android（GitHub Actions）**：进合并队列时或 `main` 按批（`batch-verify.yml`）验证 Windows / Android 打包、自动更新与平台专属逻辑（GitHub Mac CI 在 `MAC_CI_ENABLED` 开启前跳过）。
  - **L3 维护者真机**：仅限云端无法完成的真机体验与本机凭据操作，下沉前须写清已验结果与 L3 逐条判定单；禁止在维护者使用电脑时弹窗抢前台焦点。
- **跨仓共享基础设施**：同组织三仓（`OA-Creation/lantern`、`OA-Creation/XL_Translator`、`OA-Creation/moments-photo-memory`）业务代码互不依赖；本机算力排队继续使用 `mac-ci-turn`，Mac CI 开关与路由规则以本仓 `mac-route.yml` 与 [`docs/guide/mac-runner.md`](../../docs/guide/mac-runner.md) 为唯一事实源，后续迁入 Tart 虚拟机后的变更由本仓通知其余两仓同步。
