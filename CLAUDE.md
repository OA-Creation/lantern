# Lantern — Claude Code Instructions

> Shared conventions live in [`AGENTS.md`](AGENTS.md) — read it first. It is the repo-wide guide for every assistant (Claude Code, Codex, others). This file only holds Claude-specific extras.
>
> Two things in `AGENTS.md` matter most and are easy to get wrong:
> - **One worktree per task.** On maple's Mac never edit code in the main clone; cloud sessions work in their own container clone. Both land by branch + PR.
> - **Land through the merge queue.** `main` refuses direct pushes: open a PR, then enable auto-merge once its fast checks pass and its review is done; the queue runs the slow checks and merges.

## Working rules (from 2026-12-22)

These replace earlier rules on models, PR size, threads and review wherever they disagree; maple's later words win. Releases, tags, spending money, speaking publicly, deleting maple's files and changing the UI design still need maple's confirmation.

**Models.** Three tiers only: **Sonnet medium → Opus low → Opus high** (no Opus medium, Sonnet high, advisor or opusplan). Set model and effort explicitly whenever a thread or subagent starts.

| Work | Model |
| --- | --- |
| Writing code (the default, and whenever unsure) | Opus low |
| Small fix (≤ 200 lines) with the change already spelled out, adding tests, copy and explanatory text, moving code | Sonnet medium |
| Code touching sync, migrations, backup/restore, deletion, credentials/privacy, concurrency/races, several modules, or a bug of unknown cause | Opus low |
| New UI, mockups, spatial layout; planning, splitting work, coordination; ordinary PR review | Opus low |
| High-risk PR review (see Review) | Opus high, in a separate thread |
| Screenshot-vs-mockup checks, copy edits from comments, long docs and ledgers, repeated verification, driving a computer or web page | Sonnet medium |

**Escalate.** Work written by Sonnet that fails one review goes straight to a new Opus low thread. Otherwise escalate when a review still leaves must-fix items, or the same test fails after two fixes: stop, write down what was tried, and hand over to a new Opus low thread (never switch models inside a thread — the whole conversation is re-read at full price). If Opus low fails once, Opus high looks for the root cause. The same problem fixed a third time within 72 hours: stop patching, have an Opus low thread find the root cause, then fix it once.

**One topic, one PR** (replaces "one task, one PR"). A topic is something that is accepted and reverted together: one branch, one PR.
- Size: 300–400 changed lines including tests when the PR is opened, at most 600 after review fixes (lock files, generated files and the i18n tables don't count). Won't fit: split before starting. Pure moves, deletions and docs-only changes have no line limit.
- Under 300: combine with work on the same topic (small fixes to the same page, module or cause, follow-ups from one review, the same kind of test fix). If there is nothing to combine, open it alone: don't wait for filler and don't mix in unrelated changes.
- Keep apart: high-risk and ordinary changes; what needs maple's decision and what does not; unrelated topics; pure moves and behaviour changes.
- Topics that touch the same file run one after another, never in two threads at once. Don't stack PRs; if unavoidable, two levels at most.

**Threads** (saves tokens, keeps the prompt cache):
- Fix model and effort at the start; put rules and the task brief first and don't keep rewriting them.
- Write, self-test, review and fix in one stretch, ideally within an hour; fixes go back to the same thread.
- Small changes may follow one another in the same thread, each with its own branch and PR.
- A thread stopped for over an hour is not woken: start a new one with the brief, the PR link and the list of fixes.
- **No repeated status checks.** After opening a PR, subscribe to its events and enable auto-merge, then end the turn. Waiting on Mac results works the same way.
- Full logs go to a file; the conversation keeps only failures and totals. Search first, then read the parts you need.
- Test and review everything locally, then push once. Don't merge `main` to catch up, only to resolve a real conflict.
- A thread reports four things: result, PR, what is unverified, who needs to do what.

**Review.** Every PR is reviewed, never by its author, by a freshly started reviewer that gets only the task brief and the diff.
- Ordinary PR: the writing thread runs the read-only `reviewer` agent (`.claude/agents/reviewer.md`, Opus low). Save the task brief and `git diff origin/main...HEAD` as two temporary files and pass only their paths, no explanation of your own. Paste the result into the PR as it is.
- High-risk PR — sync and sharing, database migrations, backup/restore, import/export, deletion, credentials/privacy, signing and releases, test thresholds or CI: the coordinator opens a separate Opus high review thread and reads the full diff before queueing.
- At most one full review plus one review of the fixes. More than 5 must-fix items, or a failed second review: escalate as above.
- Report only what breaks, loses data, leaks, or misses the brief — no style.
- UI PRs: after self-testing, screenshot with a fixed window size, data, language and scheme (Playwright in the cloud), run the `ui-check` agent on the 2–3 most changed screens, fix, screenshot and check again, then send to review; put mockup, screenshots and the diff table in the PR. Animation, gestures, scrolling and focus need frame sequences, UI tests or a real device, not static screenshots.
- On merge, leave one line in the PR: `model/effort | total lines | review rounds | must-fix count | threads | escalated? | lines at opening | must-fix in first review?`

**Merging.** A PR that has passed its review and checks, doesn't change the UI design and releases nothing is merged directly (enable auto-merge) without asking maple. This includes sync changes, which still need the separate Opus high review and the Mac checks that cover them. If a permission check blocks the merge, don't work around it: report it to the coordinator.

**Lantern specifics.** Sync and database changes are written by Opus low and reviewed by Opus high. Only one thread edits `src/pages/Reader.tsx` at a time. New keys in `src/i18n/en.json` and `zh.json` go in at their alphabetical position. Mac work (builds, unit tests, simulators, VMs) goes through `mac-ci-turn`, once on a PR's final commit after review, not on every small commit.

## Stack

- **Backend:** Rust, Tauri 2, SQLite (rusqlite), WAL mode
- **Frontend:** React 19, TypeScript, Tailwind CSS 4, Vite, React Router
- **EPUB rendering:** foliate-js (vendored in `/public/foliate-js/` — edit in place, see its `LANTERN.md`)
- **i18n:** i18next + react-i18next (`src/i18n/en.json`, `src/i18n/zh.json`)
- **Icons:** Phosphor, imported only through `src/components/icons.ts` (thin ink lines, one weight; `AiMark` is the assistant's mark, not sparkles)
- **CI:** GitHub Actions — `ci.yaml` (pushes to `main`, PRs and the merge queue), `queue.yml` (slow Linux/Windows/Android checks, merge queue only; GitHub Mac CI is paused with `MAC_CI_ENABLED` off, daily macOS builds/headless tests run locally in isolated worktrees via `mac-ci-turn`, and real-window UI tests are run by hand in a Tart VM), `release.yml` & `ios-testflight.yml` (tag-triggered cloud builds/signing for all four platforms, unaffected by `MAC_CI_ENABLED`), `release-tag.yml` (one-click release: tags on GitHub, then runs `release.yml`)

## Project Layout

```
src/                    # React frontend
  pages/                # Home, Reader, BookDetails, FlashcardReview (+ per-page subdirs; 词卷 Quiz pages are withdrawn to the `feature/word-quiz` branch)
  components/           # UI components
    ui/                 # Primitives: Button, Input, Select, Slider, Toggle
    settings/           # Settings modal sections (one per tab)
  hooks/                # Custom hooks (useSettings, useBooks, useAiChat, etc.)
  i18n/                 # Translation JSON files
src-tauri/              # Rust backend
  src/commands/         # Tauri command modules
  src/sync/             # iCloud event-log sync engine
  src/mcp/              # MCP server
  src/ai/               # AI provider implementations
  migrations/           # SQL schema files (versioned)
docs/
  features/             # Feature specs (product-level)
    archive/            # Shipped feature specs
  impls/                # Implementation plans (code-level, with Figma design prompts)
    archive/            # Shipped implementation plans
  guide/                # Implementation guides
    archive/            # Completed guides
  roadmap/              # Milestone plans
    archive/            # Completed milestones
```

## Workflow

- **Planning:** For non-trivial features, the planning thread writes its handoff (order, dependencies, what can run in parallel) to the project folder `/mnt/project-files/<topic>/`; the implementation PR leaves a short `docs/impls/<feature-name>.md` only when the design needs explaining later. Figma prompts only when maple asks for them.
- **Feature specs** live in `docs/features/` — these are product-level; don't modify them during implementation.
- **Commits:** a branch and a PR through the merge queue — see `AGENTS.md`.
- **Backend tests:** Write unit tests for new backend commands before moving to frontend.
- **Cargo.lock:** Run `cargo check` after version bumps to sync `Cargo.lock` before committing.
- **Version bumps & releases:** Tag with `v` prefix — push it from maple's Mac or run `release-tag.yml` — only after maple confirms in words (see `AGENTS.md` → Commits & Releases).
- **Pre-release health check:** Before every `/release`, run a repo-wide health check (stale branches, outdated docs, dangling references; prune the issue ledger) and report only the conclusions to the user.

## Skills (slash commands)

- `/release` — Bump version, tag, push, wait for CI, publish GitHub release with notes
- `/feature` — Create, list, or manage feature specs (`docs/features/`) and GitHub issues
- `/bug` — Report, list, or manage bug reports as GitHub issues
- `/ship` — Commit, open a PR, enable auto-merge so the merge queue lands it (every change goes this way — see `AGENTS.md`)

## Conventions

- Settings are stored as key-value pairs in SQLite (`settings` table). Use `useSettings` hook on frontend, `commands/settings.rs` on backend.
- Sensitive data (API keys, OAuth tokens) goes in `secrets.db`, never `lantern.db`. `secrets.db`
  itself never enters the sync container — that container is browsable in Files.app
  (`NSUbiquitousContainerIsDocumentScopePublic`), so no credential belongs in it, encrypted or
  not. **Credentials sync only through an end-to-end encrypted record store**
  (`src-tauri/src/credential_sync.rs`, `docs/impls/credential-sync.md`): today iCloud Keychain
  synchronizable items on Apple platforms; the WebDAV store (planned) uploads only ciphertext
  under a sync key that never leaves the user's devices. Locally they still live in `secrets.db`.
  OAuth tokens never sync. Do not add a credential-bearing column, file, or sync event to
  `lantern.db`, and never put a credential in the library sync folder in plaintext.
- All user-facing strings must use i18n keys — never hardcode English text in components.
- Font sizes come from the eight-step type scale only (`text-micro` 11, `text-caption` 12, `text-body` 13, `text-callout` 14, `text-subhead` 16, `text-title` 18, `text-headline` 22, `text-display` 26; defined in `src/index.css`). No `text-[Npx]` and no `text-xs`…`text-3xl`; a sentence is never smaller than `text-caption`. `scripts/check-type-scale.mjs` (in `npm run lint`) enforces it; a real exception carries a `type-scale-exempt: <why>` comment. See `docs/impls/type-scale.md`.
- Settings rows are `SettingsRow` (`settings/SettingsRow.tsx`: title, hint, control; renders `SETTINGS_ROW` from `settings/types.ts`). Two layers: title and one control, then the hint spanning the row — 44px with a title alone, about 62 with a hint, 73px on a phone. On desktop and phone alike consecutive rows group into one rounded block (`.settings-pane .settings-row` in `index.css`), on the settings scope's grounds (`.settings-scope`: light page, deeper blocks; see `docs/design/ui.md#grounds`); a custom row joins by carrying the `settings-row` class; don't hand-draw dividers. The rules, one line each (`docs/impls/settings-redesign.md`):
  - **S1 Selection is tone, never an outline.** Single choice of 2–5 short options: `Segmented`; more or longer: `Select`; multiple: `Chip`; tabs: `Segmented`. No `border-accent` / `ring-accent` for selection (`scripts/check-settings-selection.mjs`); a colour swatch is the one exception.
  - **S2 A hint is one line in every language** (desktop: ~36 Chinese / 75 Latin characters), under the title and control, no full stop. Skip it when the title says it; option meanings go in the `Select` options; principles go in `DetailedHint`. `npm run smoke:ci` fails a hint that overflows.
  - **S3 Three control widths, right-aligned:** switch, stepper, `ROW_CONTROL_WIDTH` (180) for selects and fields. Buttons take their text width. One control per row; one that does not fit stacks under the title (`SettingsRow stacked`).
  - **S4 Every row lives in a block:** `SettingsGroup` gives an optional small heading and a one-line footnote; ≤ 6 rows a block. Tinted strips (`SettingsNotice`) are for state and warnings only.
  - **S5 Over 12 rows, split the page into tabs.** No subtitle under a pane's title.
- Light and dark are scopes, not just the root's `.dark`: a subtree can wear `scheme-light` / `scheme-dark` (the reader's shell does, after its paper). Any variable that differs in the dark sheet goes in `.dark, .scheme-dark` and, at its light value, in `.scheme-light`; component CSS uses `@variant dark`, not `.dark …`; a portal out of a scope carries it with `schemeScopeOf()`. Text is WCAG AA in both sheets: text on an accent/danger fill is `text-on-accent` / `text-on-danger`, accent text is `text-accent-text`, content never takes `text-text-placeholder`. `scripts/check-color-scheme.mjs` (lint) and the `contrast` smoke check (whole app + reader) enforce it. See `docs/impls/color-scheme-scope.md`.
- AI streaming uses per-request event channels via Tauri event emitter.
