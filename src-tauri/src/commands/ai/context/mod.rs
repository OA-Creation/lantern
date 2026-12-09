//! The context layer: what each AI entry sends a provider, assembled in one
//! place instead of per command, so the reading-protection, language and
//! selection rules are written once. See docs/impls/ai-context-layer.md.

pub(super) mod chat;
#[cfg(test)]
mod eval;
pub(super) mod language;
pub(super) mod learner;
pub(super) mod retrieval;
