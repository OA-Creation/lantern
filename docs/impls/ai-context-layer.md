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
- `context/language.rs` — `normalize_language` / `response_language`: any `zh*` locale tag
  is Chinese. Every entry reads the `language` setting through it.
- `context/learner.rs` — `LearnerSettings`: unified reader settings (`explanation_mode`,
  `cefr`, `style`, `translation_language`, `language`), plus `explains_in_english()` and
  `reader()`. Used by the background reading aids (`pregloss`, `sentence_gloss`, `weave`)
  instead of hardcoding "a Chinese adult" / B1; `pregloss` and `sentence_gloss` key their
  local cache by variant so Chinese/English glosses and sub-B1 supersets stay cached apart.
- `context/eval.rs` — the AI eval's bridge (test-only): imports a scenario's fixture book into
  a fresh library, indexes it for chat scenarios (`assemble_chat` with an offline `ChatEnv`),
  and runs `pregloss`, `sentence_gloss`, and `weave` through their real `ensure_chunks`
  pipelines with a capturing closure. See `scripts/ai-eval/README.md`.

## Rules

- A new AI entry assembles through this layer. Moving an existing one in keeps its prompt
  byte-for-byte unless the PR names the change; its eval scenarios move from the JS mirror
  to the Rust output in the same PR.
- Network calls stay behind the env trait so the eval and unit tests never need a key.
- Prompt caching stays as it is (stable / variable halves); budgets and cache tiers are out
  of scope (audit plan 4, not taken).

Plan and order of the remaining moves: project folder `ai-context-stage3-2026-12-09/PR拆分.md`.
