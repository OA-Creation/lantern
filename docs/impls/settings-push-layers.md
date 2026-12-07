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
