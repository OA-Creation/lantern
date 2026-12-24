//! Relationships between a book's people, collected in the background and read
//! only up to a position.

pub(crate) mod checks;
pub(crate) mod collect;
pub(crate) mod names;
pub(crate) mod store;
// Read by the command that comes next.
#[allow(dead_code)]
pub(crate) mod view;
