//! Names that are one person's by the book's alias table.
//!
//! The table comes from a model that has seen summaries of the whole book, and
//! has no positions. So it speaks in full only to who may see the whole book:
//! before that, "Riddle" and "Voldemort" being one person would give the story
//! away, and it only confirms two names that look alike, or what the reader
//! has taught it.

use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{params, Connection};

use super::names::alike;
use super::store::Relation;
use super::whose::NameLink;
use crate::ai::grounding::aliases::foldable_name_text;
use crate::error::AppResult;

type Folded = Vec<char>;

/// One row of the table.
struct Saved {
    alias: Folded,
    canonical: Folded,
    taught: bool,
}

/// Pass the rows as read: only names they print are joined. `knows_all` is
/// for a reader who may see the whole book.
pub(super) fn by_alias(
    conn: &Connection,
    book_id: &str,
    knows_all: bool,
    rows: &[Relation],
) -> AppResult<Vec<NameLink>> {
    // Whom each alias stands for, and whether the reader said so.
    let mut meant: BTreeMap<Folded, BTreeMap<Folded, bool>> = BTreeMap::new();
    let mut heads: BTreeSet<Folded> = BTreeSet::new();
    let mut statement = conn.prepare(
        "SELECT alias, canonical, source = 'user' FROM book_person_aliases
         WHERE book_id = ?1 AND kind = 'name'",
    )?;
    let saved = statement.query_map(params![book_id], |row| {
        let (alias, canonical): (String, String) = (row.get(0)?, row.get(1)?);
        Ok(Saved {
            alias: foldable_name_text(&alias),
            canonical: foldable_name_text(&canonical),
            taught: row.get(2)?,
        })
    })?;
    let saved: Vec<Saved> = saved.collect::<Result<_, _>>()?;
    let printed: BTreeSet<&str> = rows
        .iter()
        .flat_map(|row| [row.a_printed.as_str(), row.b_printed.as_str()])
        .collect();
    for row in &saved {
        let (alias, canonical) = (row.alias.clone(), row.canonical.clone());
        if !is_only_found(row, &saved) {
            heads.insert(canonical.clone());
        }
        // Another spelling of the same name says nothing of whom it means.
        if alias != canonical {
            let whom = meant.entry(alias).or_default();
            *whom.entry(canonical).or_default() |= row.taught;
        }
    }
    // A name that heads a group of its own is somebody already: "Catherine"
    // the mother is not "Catherine Linton", whom others call Catherine.
    for (alias, whom) in &mut meant {
        if heads.contains(alias) {
            whom.insert(alias.clone(), false);
        }
    }
    // Each by the name that heads their group, with the names they go by.
    let mut people: BTreeMap<Folded, BTreeMap<Folded, bool>> = heads
        .into_iter()
        .map(|head| (head.clone(), BTreeMap::from([(head, true)])))
        .collect();
    for (alias, mut whom) in meant {
        // The reader knows better than the model.
        if whom.values().any(|taught| *taught) {
            whom.retain(|_, taught| *taught);
        }
        // "Miss Bennet" is any of five sisters.
        if whom.len() > 1 {
            continue;
        }
        for (canonical, taught) in whom {
            if let Some(names) = people.get_mut(&canonical).filter(|_| canonical != alias) {
                names.insert(alias.clone(), taught);
            }
        }
    }
    let mut links = Vec::new();
    for names in people.values() {
        let theirs: Vec<(&str, bool)> = printed
            .iter()
            .filter_map(|name| Some((*name, *names.get(&foldable_name_text(name))?)))
            .collect();
        for (index, (a, a_taught)) in theirs.iter().enumerate() {
            for (b, b_taught) in &theirs[index + 1..] {
                if knows_all || (*a_taught && *b_taught) || alike(a, b) {
                    links.push(NameLink {
                        a: a.to_string(),
                        b: b.to_string(),
                        taught: *a_taught && *b_taught,
                    });
                }
            }
        }
    }
    Ok(links)
}

/// Whether a row says no more than that a name of somebody else's group holds
/// the alias. Under "Bennet" the index finds every longer name in the text
/// (`aliases::name_runs_for_alias`), and that makes Elizabeth Bennet no other
/// person than Elizabeth, whom the table knows by both names. But a Catherine
/// Linton found under "Catherine" is another than the Catherine who goes by
/// that name as well.
fn is_only_found(row: &Saved, saved: &[Saved]) -> bool {
    let words = |name: &Folded| -> BTreeSet<String> {
        let name: String = name.iter().collect();
        name.split(' ').map(str::to_string).collect()
    };
    let goes_by = |head: &Folded, name: &Folded| {
        head == name
            || saved
                .iter()
                .any(|other| other.canonical == *head && other.alias == *name)
    };
    let mut others = saved
        .iter()
        .filter(|other| other.alias == row.canonical && other.canonical != row.canonical)
        .peekable();
    !row.taught
        && row.alias != row.canonical
        && words(&row.canonical).is_superset(&words(&row.alias))
        && others.peek().is_some()
        && others.all(|other| !goes_by(&other.canonical, &row.alias))
}
