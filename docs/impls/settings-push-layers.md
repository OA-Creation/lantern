# Phone settings: pages pushed one over another (2026-12-07)

maple chose navigation **N1, everything pushes** on 2026-12-07 (comparison page:
the planning thread's 对照页, handoff `settings-push-layers-2026-12-07/实现交接.md`
in the project files). This is PR2 of that plan; PR1 lays the ground colours and
the settings scope, PR3 puts the other pages' content in blocks.

## What the phone shows

- **设置** — seven rows in three blocks (`SETTINGS_HOME_GROUPS`):
  通用 · 阅读 · 学习 / AI · 书库与同步 / 高级 · 关于. A row shows its current
  value on the right where one is known without asking (language, level,
  whether a model is connected, whether sync is on).
- **A home's list** — 阅读, 学习, AI and 高级 (`hasPaneList`) open on a short
  list of their panes: a name and one line each (`subtitleKey`, S2: one line,
  no full stop). There is no tab strip on a phone. 通用, 书库与同步 and 关于
  have one pane and open on it.
- **A pane**, and **a page inside it** (a service, a model, 生词辅助, 自定义
  语音, each step of 接入服务).

The desktop dialog is unchanged: sidebar, tabs as `Segmented`, 高级's list.

## How it works

- `SettingsModal.tsx` keeps the first three levels in state (`activeSection`,
  `activeView`, `listHome`). A page inside a pane is the pane's own state; its
  `SettingsSubPageHeader` reports itself through `SettingsStackContext`
  (`settings/settings-stack.ts`) and, on a phone, draws nothing: its title goes
  into the nav bar beside the round back button.
- **One way back.** The back button, Escape, the left-edge swipe and Android's
  back key (which replays Escape, `docs/impls/android-shell.md`) all call
  `stepBack`: an overlay preview, then a page inside a pane, then pane › list
  › 设置, then close. A deep link (`open-settings` with a section and view, the
  command palette, the reader's links) lands with its levels already under it,
  so back walks up one at a time.
- **History.** Each level has a key (`narrowLevelOf`); `nextHistory`
  (`settings-stack-history.ts`, unit-tested) says whether a change is a push, a
  pop or neither, and rebuilds the history from the structure when a link jumps
  into another home.
- **Motion.** Every tap inside settings (and Escape) first takes a still copy of
  the screen (`takeSnapshot`: a DOM clone, `inert` and `aria-hidden`, after the
  live screen in the DOM). When the level then changes, the copy slides: under
  the new page for a push (left 28 %, a little darker), over the returning page
  for a pop. Push is `--motion-travel`, pop `--motion-base`, both on
  `--spring-smooth`; nothing moves under reduced motion. The copy taken for a
  push stays with the covered level, so a swipe back shows it underneath,
  following the finger (`useEdgeSwipeBack`'s `onFrame`).
- **Scroll.** A pushed page starts at its top; a page come back to returns to
  where it was left.

No settings key or backend command changed.

## Checked

L1 Playwright at 393×812 (touch, iOS platform), zh and en, paper and dark: every
level, each way back (button, Escape, a drag from the left edge), and deep links
to 语音, 书库与同步, 正文标记 and 生词辅助 walking back to 设置. Screenshots
before and after are on the PR.

## 侧边栏即设置

maple 于 2026-12-08 选定方案 1「推页桌面 · 满屏接力」（对照页
`design-settings-drawer/index.html`），去掉手机侧边栏里与底部标签栏和首页
`ShelfChips` 重复的五个工作区入口与书架分组，让左边缘右滑直接露出设置首页：

- **推页桌面（`PhoneDrawer.tsx` + `phone-drawer-motion.ts` + `phone-swipe-engine.ts` + `compositor-spring.ts`）**：在手机端首页的
  五个底部标签页（首页、生词本、笔记、讨论、阅读记录）任意一页，从左缘 20 px 或主舞台任意非横滚区域
  右滑，或点击首页右上角头像按钮，主舞台（含浮动标签栏）跟手向右推开并缩成
  `scale(0.92)`、`24px` 圆角、带暖棕阴影的纸卡（393 px 屏宽下推至 `x=312px`，
  右侧露边 `81px`），底下直接露出 `.settings-scope` 设置桌面。
  - **纯 GPU 合成层驱动**：激活期间仅由静态类 `.phone-drawer-stage-elevated` 持有 `24px`
    圆角与阴影，拖拽与弹簧每帧只更新 `transform: translate3d(...) scale(...)`（二级页接力
    使用独立遮罩 `.phone-drawer-desk-scrim` 的 `opacity` 替代 `filter: brightness(...)`），
    跟手阶段在输入事件里直接写 style，全程零 `border-radius`/`filter` 逐帧重绘与零强制回流
    （`LargeTitleBar` 的 `MutationObserver` 同步忽略不涉及 `display: none` 切换的 `style` 变更）。
  - **触摸优先与物理跟手**：首页根节点上的 touch 监听全部 passive（书架滚动不等 JS）；
    `{ passive: false }` 的 `touchmove` 只挂在左缘 20 px 条和露边关闭区（二者 `touch-action: none`），
    WebKit 在 touchstart 时按监听区域决定该次触摸的 move 是否同步，所以必须常驻、不能触摸开始时再挂。
    8 px 方向锁确立后接管；锁点扣除起手死区实现 0 px 跳变起手；松手使用 70 ms 停顿衰减窗口测速，
    解析临界阻尼弹簧（`stepAnalyticalSpring`，ω = 28，$\zeta = 1.0$）继承初速度，
    由 `compositor-spring.ts` 采样成 WAAPI 关键帧（关键帧之间 `linear`，不用 iOS 18 不加速的 `linear()`）
    交给合成器收尾；点击触发的开合、push/pop 同样走它。动画途中触摸读当前绘制位置原地抓停接管；
    `prefers-reduced-motion: reduce` 下不缩放、不位移，仅以 `--motion-instant` 线性淡入。
  - **零拖拽中重渲染**：设置摘要在挂载时批量预热并在关闭后/返回时单次合并刷新，不闪骨架屏；
    `SettingsModal` 预加载与初始焦点测量推迟到开启动画落位之后。
- **顶部头像与分组**：设置桌面顶部左侧为「设置」，右侧为头像和显示名称胶囊（点击
  进入「通用」并聚焦「显示名称」输入框）；下方三组七行复用 `SETTINGS_HOME_GROUPS`
  与平台可用性过滤，右侧实时显示语言、CEFR 等级、AI 连接状态与同步开关，取值与
  手机设置首页完全一致。
- **满屏接力与深层直关（`settings-open.ts` + `SettingsHost.tsx` + `SettingsModal.tsx`）**：
  - 点击任一分组行时，`SettingsModal` 满屏推入（`--motion-travel` +
    `--spring-smooth`），同时底层设置桌面视差左移 28% 并轻暗，右侧首页纸卡顺势滑出
    屏幕右缘。多子页分组（阅读、学习、AI、高级）落到二级列表，单页分组（通用、
    书库与同步、关于）落到对应页面，均沿用既有 N1 推入栈。
  - 从第一层子页点返回、按 Escape 或左缘右滑时，跟手或平滑退回设置桌面，右侧首页
    露边同步探回。
  - 第二层及以下深层子页（`ancestors.length >= 2`）在导航栏右侧显示 `×` 按钮，
    经未保存表单守卫后一步关闭设置并合回首页。
- **深链与桌面端不变**：带目标分区/视图的 `open-settings` 事件（阅读页入口、首页
  「找不到书」、命令面板等）仍直接落到对应子页；电脑端仍由 `NavRail` 打开原有弹窗。
