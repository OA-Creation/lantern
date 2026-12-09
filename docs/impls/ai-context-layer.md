# AI context layer

What each AI entry sends a provider is assembled in `src-tauri/src/commands/ai/context/`,
not inside each command. Audit 2026-12-08 found 21 entries each building their own prompt,
so a rule fixed in one (the selected sentence, reading protection, the reader's language)
stayed broken in the others.

## Shape

- `context/chat.rs` — `assemble_chat(db, env, ChatEnvelope) -> ChatAssembly`: route,
  reading-protection cutoff, sources, history and system content for `ai_chat`. Everything
  that reaches outside the database goes through `ChatEnv` (intent tie-break, query
  embedding, UI events, scheduling an index build). `ai_chat` passes `TauriChatEnv`; the
  command itself only claims the answer slot and streams.
- `context/language.rs` — `normalize_language`: any `zh*` locale tag is Chinese. Every
  entry reads the `language` setting through it.
- `context/learner.rs` — `LearnerSettings::load`: explanation mode, CEFR level, style,
  translation language and app language, normalized once. The learning card, explain and a
  custom action read the reader through it. Explain and a custom action also carry the reader
  profile (`profile::injection_block`), as a discussion turn with a passage attached does.
- Each entry keeps its own `assemble_<entry>` next to its command (`learning_card.rs`,
  `explain.rs`, `custom_action.rs`); the command validates, assembles and streams.
- `context/eval.rs` — the AI eval's bridge (test-only): imports a scenario's fixture book into
  a fresh library, indexes it, and runs `assemble_chat` with an offline `ChatEnv`; a request's
  `entry` (`learning_card`, `explain`) picks another entry's assembler instead. See
  `scripts/ai-eval/README.md`.

## Rules

- A new AI entry assembles through this layer. Moving an existing one in keeps its prompt
  byte-for-byte unless the PR names the change; its eval scenarios move from the JS mirror
  to the Rust output in the same PR.
- Network calls stay behind the env trait so the eval and unit tests never need a key.
- Prompt caching stays as it is (stable / variable halves); budgets and cache tiers are out
  of scope (audit plan 4, not taken).

Plan and order of the remaining moves: project folder `ai-context-stage3-2026-12-09/PR拆分.md`.
