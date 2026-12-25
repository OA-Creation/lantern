//! Relationships between a book's people, collected in the background and read
//! only up to a position.

mod alias_joins;
pub(crate) mod changes;
pub(crate) mod checks;
pub(crate) mod collect;
// Not used by the graph yet, like `whose`.
#[cfg(test)]
mod groups;
pub(crate) mod names;
mod passage_names;
pub(crate) mod store;
pub(crate) mod view;
#[cfg(test)]
mod whose;
